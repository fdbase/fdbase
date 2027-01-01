/**
 * BotsDialogs — 30-second minimal creation & confirmation modals:
 * - `CreateBotDialog`: 3 role presets (ZeroClaw pinned first), pre-checked recommended capability
 *   chips, collapsible Advanced section (emoji, slug, system_prompt, dedicated `bot.model` override
 *   [`ZC-22`], harness engine).
 * - `CreateRoomDialog`: multi-colleague room creation with optional deterministic summarizer picker
 *   when >=2 colleagues are selected.
 * - `ConfirmDangerDialog`: ToneDialog-based destructive confirmation modal (replaces native confirm).
 *
 * Aligns with `ZC-14` (zero `text-[11px]`/`text-[10px]`, semantic radii, `resolveMotionStyle`),
 * and NSH v0.12 rules: no props destructuring, per-field `signal("")`, IME-guarded `ToneInput`,
 * and `<If when={props.open}>` conditional mounting.
 */
import { computed, type JSX, Scroll, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import type {
  BotPluginBindingInput,
  BotSummary,
  CreateBotThreadRequest,
  GatewayModelItem,
} from "../../lib/types";
import {
  EngineIcon,
  MOTION,
  resolveMotionStyle,
  ToneBadge,
  ToneButton,
  ToneDialog,
  ToneIcon,
  type ToneIconName,
  ToneInput,
  ToneSwitch,
} from "../../ui";
import {
  accessLevelToCapabilities,
  BOT_CAPABILITY_MATRIX,
  BOT_ROLE_PRESETS,
  type BotComputeNodeOption,
  type BotRolePreset,
  clampMaxConcurrentTasks,
  type CreateBotPayloadWithHarness,
  CURATED_BOT_AVATARS,
  formatHarnessEngineLabel,
  formatLocalHarnessLabel,
  formatWorktreeModeLabel,
  HARNESS_ENGINES,
  type HarnessEngineOption,
  LOCAL_HARNESS_KINDS,
  localHarnessEngineIconId,
  type LocalHarnessKind,
  mergeComputeNodeOptions,
  resolveBotAvatarIcon,
  serializeLocalHarnessBinding,
  slugifyBotName,
  WORKTREE_MODE_OPTIONS,
  type WorktreeModeOption,
} from "./botsData";
import { bt } from "./botsI18n";

const QUICK_AVATAR_ICONS: readonly ToneIconName[] = CURATED_BOT_AVATARS;

function resolveInitialPreset(presetId?: string | null): BotRolePreset {
  if (presetId) {
    const matched = BOT_ROLE_PRESETS.find((p) => p.id === presetId);
    if (matched) return matched;
  }
  return BOT_ROLE_PRESETS[0];
}

function buildBindingsFromSelection(
  preset: BotRolePreset,
  selectedIds: readonly string[],
): BotPluginBindingInput[] {
  const recByPlugin = new Map(
    preset.recommendedCapabilities.map((cap) => [cap.pluginId, cap]),
  );
  const specByPlugin = new Map(BOT_CAPABILITY_MATRIX.map((spec) => [spec.pluginId, spec]));
  const result: BotPluginBindingInput[] = [];

  for (const pluginId of selectedIds) {
    const spec = specByPlugin.get(pluginId);
    if (!spec) continue;
    const rec = recByPlugin.get(pluginId);
    const allowedCapabilities = rec
      ? accessLevelToCapabilities(rec.accessLevel, spec.pluginDriver)
      : [...spec.defaultCapabilities];
    result.push({
      plugin_id: spec.pluginId,
      plugin_driver: spec.pluginDriver,
      allowed_capabilities: allowedCapabilities,
      required_role: "member",
      hitl_required: rec ? rec.hitlRequired : false,
      enabled: true,
    });
  }
  return result;
}

export interface CreateBotDialogProps {
  open: boolean;
  availableComputeNodes?: readonly BotComputeNodeOption[];
  availableNodes?: readonly string[];
  onClose: () => void;
  onCreate: (payload: CreateBotPayloadWithHarness) => Promise<void>;
  gatewayModels?: GatewayModelItem[];
  onCreateWithBindings?: (
    req: CreateBotPayloadWithHarness,
    bindings: BotPluginBindingInput[],
  ) => Promise<void>;
  initialPresetId?: string | null;
}

export function CreateBotDialog(props: CreateBotDialogProps): JSX.Element {
  return (
    <If when={props.open}>
      <CreateBotDialogInner
        availableComputeNodes={props.availableComputeNodes}
        availableNodes={props.availableNodes}
        onClose={props.onClose}
        onCreate={props.onCreate}
        gatewayModels={props.gatewayModels}
        onCreateWithBindings={props.onCreateWithBindings}
        initialPresetId={props.initialPresetId}
      />
    </If>
  );
}

interface CreateBotDialogInnerProps {
  availableComputeNodes?: readonly BotComputeNodeOption[];
  availableNodes?: readonly string[];
  onClose: () => void;
  onCreate: (payload: CreateBotPayloadWithHarness) => Promise<void>;
  gatewayModels?: GatewayModelItem[];
  onCreateWithBindings?: (
    req: CreateBotPayloadWithHarness,
    bindings: BotPluginBindingInput[],
  ) => Promise<void>;
  initialPresetId?: string | null;
}

function CreateBotDialogInner(props: CreateBotDialogInnerProps): JSX.Element {
  const initial = resolveInitialPreset(props.initialPresetId);
  const selectedPresetId = signal<BotRolePreset["id"]>(initial.id);
  const name = signal(initial.defaultName);
  const description = signal(initial.description);
  const slug = signal(initial.defaultSlug);
  const slugEdited = signal(false);
  const avatarEmoji = signal(initial.avatarEmoji);
  const engine = signal<HarnessEngineOption>(initial.defaultEngine);
  const selectedModelId = signal<string | null>(null);
  const systemPrompt = signal(initial.systemPrompt);
  const selectedCapIds = signal<string[]>(
    initial.recommendedCapabilities.map((c) => c.pluginId),
  );
  const showAdvanced = signal(false);

  // Unified Local Compute-Node Harness Routing Binding (`LocalHarnessBinding`)
  const localBindingEnabled = signal(false);
  const localHarnessKind = signal<LocalHarnessKind>("zeroclaw");
  const computeNodeId = signal("");
  const workspaceDir = signal("");
  const fallbackToCloud = signal(true);
  const worktreeMode = signal<WorktreeModeOption>("side_by_side");
  const maxConcurrentTasks = signal(3);

  const submitting = signal(false);
  const errorMsg = signal<string | null>(null);

  const resolvedAvailableNodes = computed<BotComputeNodeOption[]>(() =>
    mergeComputeNodeOptions(props.availableComputeNodes, props.availableNodes),
  );

  const selectedComputeNodeOption = computed<BotComputeNodeOption | null>(() => {
    const nodes = resolvedAvailableNodes();
    if (nodes.length === 0) return null;
    const pickedSlug = computeNodeId().trim();
    if (pickedSlug) {
      return nodes.find((n) => n.slug === pickedSlug) ?? null;
    }
    return nodes.find((n) => n.online) ?? nodes[0] ?? null;
  });

  const quickPickAllowedRoots = computed<string[]>(
    () => selectedComputeNodeOption()?.allowed_roots ?? [],
  );

  const activePreset = computed<BotRolePreset>(
    () => BOT_ROLE_PRESETS.find((p) => p.id === selectedPresetId()) ?? BOT_ROLE_PRESETS[0],
  );

  const applyPreset = (preset: BotRolePreset) => {
    selectedPresetId.set(preset.id);
    name.set(preset.defaultName);
    description.set(preset.description);
    slug.set(preset.defaultSlug);
    slugEdited.set(false);
    avatarEmoji.set(preset.avatarEmoji);
    engine.set(preset.defaultEngine);
    systemPrompt.set(preset.systemPrompt);
    selectedCapIds.set(preset.recommendedCapabilities.map((c) => c.pluginId));
    errorMsg.set(null);
  };

  const toggleCapability = (pluginId: string) => {
    selectedCapIds.update((prev) =>
      prev.includes(pluginId)
        ? prev.filter((id) => id !== pluginId)
        : [...prev, pluginId],
    );
  };

  const handleSubmit = async () => {
    const trimmedName = name().trim();
    if (!trimmedName || submitting()) {
      if (!trimmedName) errorMsg.set("请输入同事名称");
      return;
    }
    const finalSlug = (slug().trim() || slugifyBotName(trimmedName)).replace(/^@+/, "");
    const localBinding = serializeLocalHarnessBinding({
      enabled: localBindingEnabled(),
      harness: localHarnessKind(),
      computeNodeId: computeNodeId(),
      workspaceDir: workspaceDir(),
      fallbackToCloud: fallbackToCloud(),
      worktreeMode: worktreeMode(),
      maxConcurrentTasks: clampMaxConcurrentTasks(maxConcurrentTasks()),
    });
    const req: CreateBotPayloadWithHarness = {
      name: trimmedName,
      slug: finalSlug,
      description: description().trim(),
      harness_engine: engine(),
      model: selectedModelId() || null,
      avatar_emoji: avatarEmoji().trim() || null,
      system_prompt: systemPrompt().trim() || description().trim(),
      enabled: true,
      ...(localBinding ? { local_harness_binding: localBinding } : {}),
    };
    const bindings = buildBindingsFromSelection(activePreset(), selectedCapIds());

    submitting.set(true);
    errorMsg.set(null);
    try {
      if (props.onCreateWithBindings) {
        await props.onCreateWithBindings(req, bindings);
      } else {
        await props.onCreate(req);
      }
      props.onClose();
    } catch (err) {
      errorMsg.set(err instanceof Error ? err.message : "创建失败，请重试");
    } finally {
      submitting.set(false);
    }
  };

  return (
    <ToneDialog
      open={true}
      title={bt("wizard.title")}
      testID="bots-create-bot-dialog"
      widthClass="w-[520px]"
      onClose={props.onClose}
      footer={
        <>
          <ToneButton
            variant="ghost"
            label={bt("wizard.cancel")}
            testID="bots-create-bot-cancel"
            onPress={props.onClose}
          />
          <ToneButton
            variant="primary"
            label={submitting() ? bt("wizard.creating") : bt("wizard.submit")}
            busy={submitting()}
            disabled={name().trim().length === 0}
            testID="bots-create-bot-submit"
            onPress={() => void handleSubmit()}
          />
        </>
      }
    >
      <Scroll class="max-h-[520px]" contentClass="gap-3 pr-0.5">
        {/* Role Presets (ZeroClaw pinned first) */}
        <View class="gap-1.5">
          <Text class="text-xs font-medium text-ink-secondary">
            {bt("wizard.presetLabel")}
          </Text>
          <View class="flex-row items-center gap-2">
            <Each of={BOT_ROLE_PRESETS} key={(p) => p.id}>
              {(preset) => {
                const active = () => selectedPresetId() === preset().id;
                return (
                  <Button
                    selected={active()}
                    testID={`bots-preset-${preset().id}`}
                    style={resolveMotionStyle(MOTION.press)}
                    onPress={() => applyPreset(preset())}
                    class={`flex-1 rounded-lg border px-2.5 py-2 items-start gap-0.5 active:scale-[0.98] ${
                      active()
                        ? "bg-tint-strong border-outline"
                        : "bg-tint-field border-border hover:bg-tint-strong"
                    }`}
                  >
                    <View class="flex-row items-center gap-1">
                      <Text class="text-xs">{preset().avatarEmoji}</Text>
                      <Text
                        class={`text-xs font-medium ${
                          active() ? "text-foreground" : "text-ink-secondary"
                        }`}
                      >
                        {preset().label}
                      </Text>
                    </View>
                    <Text class="text-xs text-ink-tertiary truncate">
                      {formatHarnessEngineLabel(preset().defaultEngine, "recommended")}
                    </Text>
                  </Button>
                );
              }}
            </Each>
          </View>
        </View>

        <ToneInput
          label={bt("wizard.nameLabel")}
          value={name()}
          placeholder={bt("wizard.namePlaceholder")}
          autoFocus={true}
          testID="bots-create-name-input"
          onChange={(v) => {
            name.set(v);
            if (!slugEdited()) {
              slug.set(slugifyBotName(v));
            }
          }}
          onSubmit={() => void handleSubmit()}
        />

        <ToneInput
          label={bt("wizard.descLabel")}
          value={description()}
          placeholder={bt("wizard.descPlaceholder")}
          testID="bots-create-desc-input"
          onChange={(v) => description.set(v)}
          onSubmit={() => void handleSubmit()}
        />

        {/* Recommended Capability Pack Chips */}
        <View class="gap-1.5" testID="bots-create-capabilities-section">
          <View class="flex-row items-center justify-between">
            <Text class="text-xs font-medium text-ink-secondary">
              {bt("wizard.recommendedCaps")}
            </Text>
            <Text class="text-xs text-ink-tertiary tabular-nums">
              {`已选 ${selectedCapIds().length} 项`}
            </Text>
          </View>
          <View class="flex-row flex-wrap items-center gap-1.5">
            <Each of={BOT_CAPABILITY_MATRIX} key={(c) => c.pluginId}>
              {(cap) => {
                const picked = () => selectedCapIds().includes(cap().pluginId);
                const hitlHint = () =>
                  activePreset().recommendedCapabilities.some(
                    (rc) => rc.pluginId === cap().pluginId && rc.hitlRequired,
                  );
                return (
                  <Button
                    selected={picked()}
                    testID={`bots-create-cap-${cap().pluginId}`}
                    style={resolveMotionStyle(MOTION.press)}
                    onPress={() => toggleCapability(cap().pluginId)}
                    class={`rounded-full border px-2.5 py-1 flex-row items-center gap-1 ${
                      picked()
                        ? "bg-tint-strong border-outline"
                        : "bg-tint-field border-border hover:bg-tint-strong"
                    }`}
                  >
                    <If when={picked()}>
                      <ToneIcon name="check" size={11} class="tint-foreground" />
                    </If>
                    <Text
                      class={`text-xs ${
                        picked() ? "font-medium text-foreground" : "text-ink-secondary"
                      }`}
                    >
                      {cap().label}
                    </Text>
                    <If when={picked() && hitlHint()}>
                      <Text class="text-xs text-ink-tertiary">·审批</Text>
                    </If>
                  </Button>
                );
              }}
            </Each>
          </View>
        </View>

        {/* Unified Local Compute-Node Harness Binding Section */}
        <View
          testID="bots-create-local-harness-section"
          class="gap-2.5 rounded-lg border border-border bg-tint-group p-3"
        >
          <View class="flex-row items-center justify-between gap-2">
            <Text class="text-xs font-medium text-foreground">本机算力挂载</Text>
          </View>

          <View class="flex-row items-center gap-1.5">
            <ToneButton
              size="sm"
              variant="secondary"
              selected={!localBindingEnabled()}
              label="云端默认"
              testID="bots-create-routing-cloud"
              onPress={() => localBindingEnabled.set(false)}
            />
            <ToneButton
              size="sm"
              variant="secondary"
              selected={localBindingEnabled()}
              label="挂载本机算力"
              testID="bots-create-routing-local"
              onPress={() => localBindingEnabled.set(true)}
            />
          </View>

          <If when={localBindingEnabled()}>
            <View testID="bots-create-local-harness-fields" class="gap-2.5 pt-0.5">
              <View class="gap-1.5">
                <Text class="text-xs font-medium text-ink-secondary">本机执行器</Text>
                <View class="flex-row flex-wrap items-center gap-1.5">
                  <Each of={LOCAL_HARNESS_KINDS} key={(k) => k}>
                    {(kind) => {
                      const active = () => localHarnessKind() === kind();
                      return (
                        <Button
                          selected={active()}
                          testID={`bots-create-local-harness-${kind()}`}
                          style={resolveMotionStyle(MOTION.press)}
                          onPress={() => localHarnessKind.set(kind())}
                          class={`flex-row items-center gap-1.5 rounded-md border px-2.5 py-1.5 active:scale-[0.98] ${
                            active()
                              ? "bg-tint-strong border-outline"
                              : "bg-background border-border hover:bg-tint-field"
                          }`}
                        >
                          <EngineIcon engineId={localHarnessEngineIconId(kind())} size={13} />
                          <Text
                            class={`text-xs ${
                              active() ? "font-medium text-foreground" : "text-ink-secondary"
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

              <View class="gap-1.5">
                <Text class="text-xs font-medium text-ink-secondary">目标计算节点</Text>
                <View
                  testID="bots-create-local-node-picker"
                  class="flex-row flex-wrap items-center gap-1.5"
                >
                  <Button
                    selected={!computeNodeId().trim()}
                    testID="bots-create-local-node-auto"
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
                          testID={`bots-create-local-node-pick-${node().slug}`}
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
                        </Button>
                      );
                    }}
                  </Each>
                </View>
                <ToneInput
                  value={computeNodeId()}
                  placeholder="留空自动匹配在线节点，或手动输入节点 slug"
                  testID="bots-create-local-node-input"
                  onChange={(v) => computeNodeId.set(v)}
                />
              </View>

              <View class="gap-1.5">
                <Text class="text-xs font-medium text-ink-secondary">工作区目录</Text>
                <If when={quickPickAllowedRoots().length > 0}>
                  <View
                    testID="bots-create-local-roots-picker"
                    class="flex-row flex-wrap items-center gap-1.5"
                  >
                    <Each of={quickPickAllowedRoots()} key={(r) => r}>
                      {(root, idx) => {
                        const selected = () => workspaceDir().trim() === root();
                        return (
                          <Button
                            selected={selected()}
                            testID={`bots-create-local-root-pick-${idx()}`}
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
                  testID="bots-create-local-workdir-input"
                  onChange={(v) => workspaceDir.set(v)}
                />
              </View>

              <View class="flex-row items-center justify-between gap-2">
                <View class="gap-1 flex-1">
                  <Text class="text-xs font-medium text-ink-secondary">Worktree 隔离</Text>
                  <View class="flex-row flex-wrap items-center gap-1">
                    <Each of={WORKTREE_MODE_OPTIONS} key={(m) => m}>
                      {(mode) => (
                        <ToneButton
                          size="sm"
                          variant="secondary"
                          selected={worktreeMode() === mode()}
                          label={formatWorktreeModeLabel(mode())}
                          testID={`bots-create-local-wt-${mode()}`}
                          onPress={() => worktreeMode.set(mode())}
                        />
                      )}
                    </Each>
                  </View>
                </View>

                <View class="gap-1 items-end">
                  <Text class="text-xs font-medium text-ink-secondary">最大并发</Text>
                  <View class="flex-row items-center gap-1.5">
                    <ToneButton
                      size="sm"
                      variant="secondary"
                      label="-"
                      disabled={maxConcurrentTasks() <= 1}
                      testID="bots-create-local-concurrency-dec"
                      onPress={() =>
                        maxConcurrentTasks.update((n) => clampMaxConcurrentTasks(n - 1))
                      }
                    />
                    <Text class="text-xs font-medium text-foreground tabular-nums w-[20px] text-center">
                      {String(maxConcurrentTasks())}
                    </Text>
                    <ToneButton
                      size="sm"
                      variant="secondary"
                      label="+"
                      disabled={maxConcurrentTasks() >= 16}
                      testID="bots-create-local-concurrency-inc"
                      onPress={() =>
                        maxConcurrentTasks.update((n) => clampMaxConcurrentTasks(n + 1))
                      }
                    />
                  </View>
                </View>
              </View>

              <View class="flex-row items-center justify-between gap-2 pt-0.5">
                <View class="gap-0.5 flex-1 pr-2">
                  <Text class="text-xs font-medium text-foreground">节点离线时自动回退云端</Text>
                  <Text class="text-xs text-ink-tertiary">
                    关闭后离线将暂停执行
                  </Text>
                </View>
                <ToneSwitch
                  size="sm"
                  checked={fallbackToCloud()}
                  accessibilityLabel="节点离线时自动回退云端"
                  testID="bots-create-local-fallback-switch"
                  onChange={(next) => fallbackToCloud.set(next)}
                />
              </View>
            </View>
          </If>
        </View>

        {/* Collapsible Advanced Configuration */}
        <View class="gap-2">
          <Button
            testID="bots-create-advanced-toggle"
            style={resolveMotionStyle(MOTION.hover)}
            onPress={() => showAdvanced.update((v) => !v)}
            class="flex-row items-center gap-1.5 self-start rounded-md px-1.5 py-1 hover:bg-tint-field"
          >
            <ToneIcon
              name={showAdvanced() ? "chevron-down" : "chevron-right"}
              size={13}
              class="tint-ink-secondary"
            />
            <Text class="text-xs font-medium text-ink-secondary">
              {showAdvanced() ? bt("wizard.advancedHide") : bt("wizard.advancedToggle")}
            </Text>
          </Button>

          <If when={showAdvanced()}>
            <View
              testID="bots-create-advanced-section"
              class="gap-3 rounded-lg bg-tint-group p-3"
            >
              {/* Quick Avatar Emoji Picker */}
              <View class="gap-1.5">
                <View class="flex-row items-center justify-between">
                  <Text class="text-xs font-medium text-ink-secondary">
                    {bt("wizard.emojiLabel")}
                  </Text>
                  <If when={avatarEmoji().length > 0}>
                    <Button
                      testID="bots-create-emoji-clear"
                      style={resolveMotionStyle(MOTION.press)}
                      onPress={() => avatarEmoji.set("")}
                      class="px-1.5 py-0.5 rounded-sm hover:bg-tint-strong"
                    >
                      <Text class="text-xs text-ink-tertiary">使用首字</Text>
                    </Button>
                  </If>
                </View>
                <View class="flex-row flex-wrap items-center gap-1.5">
                  <Each of={QUICK_AVATAR_ICONS} key={(ic) => ic}>
                    {(iconName) => {
                      const active = () => avatarEmoji() === iconName();
                      return (
                        <Button
                          selected={active()}
                          testID={`bots-create-emoji-${iconName()}`}
                          accessibilityLabel={`选择头像图标 ${iconName()}`}
                          style={resolveMotionStyle(MOTION.press)}
                          onPress={() => avatarEmoji.set(iconName())}
                          class={`h-7 w-7 rounded-md border items-center justify-center ${
                            active()
                              ? "bg-tint-strong border-outline"
                              : "bg-surface border-border hover:bg-tint-field"
                          }`}
                        >
                          <ToneIcon
                            name={iconName()}
                            size={14}
                            class={active() ? "tint-foreground" : "tint-ink-secondary"}
                          />
                        </Button>
                      );
                    }}
                  </Each>
                </View>
              </View>

              <ToneInput
                label={bt("wizard.slugLabel")}
                value={slug()}
                placeholder={bt("wizard.slugPlaceholder")}
                testID="bots-create-slug-input"
                onChange={(v) => {
                  slugEdited.set(true);
                  slug.set(v);
                }}
              />

              <ToneInput
                label={bt("wizard.promptLabel")}
                value={systemPrompt()}
                placeholder="描述这位同事的专业风格、输出格式与协作边界…"
                multiline={true}
                inputClass="min-h-[68px]"
                testID="bots-create-prompt-input"
                onChange={(v) => systemPrompt.set(v)}
              />

              {/* Optional Dedicated Model Override (ZC-22) */}
              <If when={Boolean(props.gatewayModels && props.gatewayModels.length > 0)}>
                <View class="gap-1.5" testID="bots-create-model-section">
                  <Text class="text-xs font-medium text-ink-secondary">
                    {bt("wizard.modelLabel")}
                  </Text>
                  <View class="flex-row flex-wrap items-center gap-1.5">
                    <ToneButton
                      size="sm"
                      variant="secondary"
                      selected={selectedModelId() === null}
                      label={bt("drawer.model.auto")}
                      testID="bots-create-model-default"
                      onPress={() => selectedModelId.set(null)}
                    />
                    <Each of={(props.gatewayModels ?? []).slice(0, 8)} key={(m) => m.id}>
                      {(model) => (
                        <ToneButton
                          size="sm"
                          variant="secondary"
                          selected={selectedModelId() === model().id}
                          label={model().display_name || model().id}
                          testID={`bots-create-model-${model().id}`}
                          onPress={() => selectedModelId.set(model().id)}
                        />
                      )}
                    </Each>
                  </View>
                </View>
              </If>

              {/* Harness Engine Override (ZeroClaw pinned first) */}
              <View class="gap-1.5">
                <Text class="text-xs font-medium text-ink-secondary">
                  {bt("wizard.engineLabel")}
                </Text>
                <View class="flex-row flex-wrap items-center gap-1.5">
                  <Each of={HARNESS_ENGINES} key={(e) => e}>
                    {(eng) => (
                      <ToneButton
                        size="sm"
                        variant="secondary"
                        selected={engine() === eng()}
                        label={formatHarnessEngineLabel(eng(), "recommended")}
                        testID={`bots-create-engine-${eng()}`}
                        onPress={() => engine.set(eng())}
                      />
                    )}
                  </Each>
                </View>
              </View>
            </View>
          </If>
        </View>

        <If when={Boolean(errorMsg())}>
          <Text class="text-xs text-destructive">{errorMsg() ?? ""}</Text>
        </If>
      </Scroll>
    </ToneDialog>
  );
}

export interface CreateRoomDialogProps {
  open: boolean;
  bots: BotSummary[];
  onClose: () => void;
  onCreate: (payload: CreateBotThreadRequest) => Promise<void>;
  onSubmitFull?: (
    req: CreateBotThreadRequest & { summarizer_bot_id?: string | null },
  ) => Promise<void>;
}

export function CreateRoomDialog(props: CreateRoomDialogProps): JSX.Element {
  return (
    <If when={props.open}>
      <CreateRoomDialogInner
        bots={props.bots}
        onClose={props.onClose}
        onCreate={props.onCreate}
        onSubmitFull={props.onSubmitFull}
      />
    </If>
  );
}

interface CreateRoomDialogInnerProps {
  bots: BotSummary[];
  onClose: () => void;
  onCreate: (payload: CreateBotThreadRequest) => Promise<void>;
  onSubmitFull?: (
    req: CreateBotThreadRequest & { summarizer_bot_id?: string | null },
  ) => Promise<void>;
}

function CreateRoomDialogInner(props: CreateRoomDialogInnerProps): JSX.Element {
  const title = signal("");
  const selectedIds = signal<string[]>(
    props.bots
      .filter((b) => b.enabled)
      .slice(0, 2)
      .map((b) => b.id),
  );
  const summarizerBotId = signal<string | null>(null);
  const submitting = signal(false);
  const errorMsg = signal<string | null>(null);

  const selectedBots = computed<BotSummary[]>(() => {
    const picked = new Set(selectedIds());
    return props.bots.filter((b) => picked.has(b.id));
  });

  const toggleBot = (botId: string) => {
    selectedIds.update((prev) => {
      const exists = prev.includes(botId);
      const next = exists ? prev.filter((id) => id !== botId) : [...prev, botId];
      if (exists && summarizerBotId() === botId) {
        summarizerBotId.set(null);
      }
      if (next.length < 2 && summarizerBotId() !== null) {
        summarizerBotId.set(null);
      }
      return next;
    });
  };

  const handleSubmit = async () => {
    const trimmed = title().trim();
    if (!trimmed || submitting()) {
      if (!trimmed) errorMsg.set("请输入协作群聊名称");
      return;
    }
    const participantIds = selectedIds();
    const summarizer = participantIds.length >= 2 ? summarizerBotId() : null;
    const payload: CreateBotThreadRequest & { summarizer_bot_id?: string | null } = {
      title: trimmed,
      participant_bot_ids: participantIds,
      summarizer_bot_id: summarizer,
    };

    submitting.set(true);
    errorMsg.set(null);
    try {
      if (props.onSubmitFull) {
        await props.onSubmitFull(payload);
      } else {
        await props.onCreate(payload);
      }
      props.onClose();
    } catch (err) {
      errorMsg.set(err instanceof Error ? err.message : "创建群聊失败");
    } finally {
      submitting.set(false);
    }
  };

  return (
    <ToneDialog
      open={true}
      title={bt("roster.newRoom")}
      testID="bots-create-room-dialog"
      widthClass="w-[460px]"
      onClose={props.onClose}
      footer={
        <>
          <ToneButton
            variant="ghost"
            label={bt("confirm.cancel")}
            testID="bots-create-room-cancel"
            onPress={props.onClose}
          />
          <ToneButton
            variant="primary"
            label="创建群聊"
            busy={submitting()}
            disabled={title().trim().length === 0}
            testID="bots-create-room-submit"
            onPress={() => void handleSubmit()}
          />
        </>
      }
    >
      <ToneInput
        label="群聊名称"
        value={title()}
        placeholder="例如：版本发布评审群"
        autoFocus={true}
        testID="bots-room-title-input"
        onChange={(v) => title.set(v)}
        onSubmit={() => void handleSubmit()}
      />

      <View class="gap-1.5">
        <Text class="text-xs font-medium text-ink-secondary">参与同事</Text>
        <If
          when={props.bots.length > 0}
          else={
            <Text class="text-xs text-ink-tertiary">
              当前空间暂无 AI 同事，创建后可随时补充。
            </Text>
          }
        >
          <Scroll class="max-h-[180px]" contentClass="gap-1.5">
            <Each of={props.bots} key={(b) => b.id}>
              {(bot) => {
                const picked = () => selectedIds().includes(bot().id);
                const avatarIcon = () => resolveBotAvatarIcon(bot().avatar_emoji);
                const initial = () =>
                  bot().name.trim().slice(0, 1).toUpperCase() || "?";
                return (
                  <Button
                    selected={picked()}
                    testID={`bots-room-pick-${bot().id}`}
                    style={resolveMotionStyle(MOTION.press)}
                    onPress={() => toggleBot(bot().id)}
                    class={`w-full flex-row items-center justify-between rounded-lg border px-3 py-2 ${
                      picked()
                        ? "bg-tint-strong border-outline"
                        : "bg-tint-field border-border hover:bg-tint-strong"
                    } ${bot().enabled ? "" : "opacity-60"}`}
                  >
                    <View class="flex-row items-center gap-2 min-w-0 flex-1">
                      <View class="h-6 w-6 rounded-full bg-tint-group items-center justify-center shrink-0">
                        <If
                          when={Boolean(avatarIcon())}
                          else={
                            <Text class="text-xs font-medium text-foreground">{initial()}</Text>
                          }
                        >
                          <ToneIcon name={avatarIcon()!} size={13} class="tint-foreground" />
                        </If>
                      </View>
                      <Text class="text-sm font-medium text-foreground truncate">
                        {bot().name}
                      </Text>
                      <Text class="text-xs text-ink-tertiary truncate">
                        {`@${bot().slug}`}
                      </Text>
                      <If when={!bot().enabled}>
                        <Text class="text-xs text-ink-tertiary shrink-0">
                          {bt("roster.disabledBadge")}
                        </Text>
                      </If>
                    </View>
                    <View class="flex-row items-center gap-1.5 shrink-0">
                      <ToneBadge
                        label={formatHarnessEngineLabel(bot().harness_engine)}
                        tone="neutral"
                      />
                      <If when={picked()}>
                        <ToneIcon name="check" size={14} class="tint-foreground" />
                      </If>
                    </View>
                  </Button>
                );
              }}
            </Each>
          </Scroll>
        </If>
      </View>

      {/* Optional Summarizer Bot Picker (shown when >= 2 colleagues are picked) */}
      <If when={selectedIds().length >= 2}>
        <View
          testID="bots-room-summarizer-section"
          class="gap-1.5 rounded-lg bg-tint-group p-2.5"
        >
          <View class="gap-0.5">
            <Text class="text-xs font-medium text-ink-secondary">总结官（可选）</Text>
            <Text class="text-xs text-ink-tertiary">
              并行回复后自动汇总摘要
            </Text>
          </View>
          <View class="flex-row flex-wrap items-center gap-1.5">
            <ToneButton
              size="sm"
              variant="secondary"
              selected={summarizerBotId() === null}
              label="不指定"
              testID="bots-room-summarizer-none"
              onPress={() => summarizerBotId.set(null)}
            />
            <Each of={selectedBots()} key={(b) => b.id}>
              {(bot) => (
                <ToneButton
                  size="sm"
                  variant="secondary"
                  selected={summarizerBotId() === bot().id}
                  label={bot().name}
                  testID={`bots-room-summarizer-${bot().id}`}
                  onPress={() =>
                    summarizerBotId.set(summarizerBotId() === bot().id ? null : bot().id)
                  }
                />
              )}
            </Each>
          </View>
        </View>
      </If>

      <If when={Boolean(errorMsg())}>
        <Text class="text-xs text-destructive">{errorMsg() ?? ""}</Text>
      </If>
    </ToneDialog>
  );
}

export interface ConfirmDangerDialogProps {
  open: boolean;
  title: string;
  description: string;
  confirmLabel: string;
  busy?: boolean;
  testID?: string;
  onCancel: () => void;
  onConfirm: () => void | Promise<void>;
}

export function ConfirmDangerDialog(props: ConfirmDangerDialogProps): JSX.Element {
  return (
    <If when={props.open}>
      <ConfirmDangerDialogInner
        title={props.title}
        description={props.description}
        confirmLabel={props.confirmLabel}
        busy={props.busy}
        testID={props.testID}
        onCancel={props.onCancel}
        onConfirm={props.onConfirm}
      />
    </If>
  );
}

interface ConfirmDangerDialogInnerProps {
  title: string;
  description: string;
  confirmLabel: string;
  busy?: boolean;
  testID?: string;
  onCancel: () => void;
  onConfirm: () => void | Promise<void>;
}

function ConfirmDangerDialogInner(props: ConfirmDangerDialogInnerProps): JSX.Element {
  const running = signal(false);
  const isBusy = () => Boolean(props.busy) || running();

  const handleConfirm = async () => {
    if (isBusy()) return;
    running.set(true);
    try {
      await props.onConfirm();
    } finally {
      running.set(false);
    }
  };

  return (
    <ToneDialog
      open={true}
      role="alertdialog"
      title={props.title}
      description={props.description}
      widthClass="w-[420px]"
      testID={props.testID ?? "bots-confirm-danger-dialog"}
      onClose={() => {
        if (!isBusy()) props.onCancel();
      }}
      footer={
        <>
          <ToneButton
            variant="ghost"
            label={bt("confirm.cancel")}
            disabled={isBusy()}
            testID="bots-confirm-danger-cancel"
            onPress={props.onCancel}
          />
          <ToneButton
            variant="danger"
            label={props.confirmLabel}
            busy={isBusy()}
            testID="bots-confirm-danger-confirm"
            onPress={() => void handleConfirm()}
          />
        </>
      }
    />
  );
}
