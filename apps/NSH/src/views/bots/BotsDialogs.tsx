/**
 * BotsDialogs — 30-second minimal creation & confirmation modals:
 * - `CreateBotDialog`: 3 role presets (ZeroClaw pinned first), pre-checked recommended capability
 *   chips, collapsible Advanced section (emoji, slug, system_prompt, model override, harness engine).
 * - `CreateRoomDialog`: multi-colleague room creation with optional deterministic summarizer picker
 *   when >=2 colleagues are selected.
 * - `ConfirmDangerDialog`: ToneDialog-based destructive confirmation modal (replaces native confirm).
 *
 * Strictly adheres to NSH v0.12 rules: no props destructuring, per-field `signal("")`,
 * IME-guarded `ToneInput`, and `<If when={props.open}>` conditional mounting.
 */
import { computed, type JSX, Scroll, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { resolvedLocale } from "../../lib/i18n";
import type {
  BotPluginBindingInput,
  BotSummary,
  CreateBotRequest,
  CreateBotThreadRequest,
  GatewayModelItem,
  McpServerSummary,
} from "../../lib/types";
import { MOTION, ToneBadge, ToneButton, ToneDialog, ToneIcon, ToneInput } from "../../ui";
import {
  accessLevelToCapabilities,
  BOT_FULL_CAPABILITY_MATRIX,
  BOT_ROLE_PRESETS,
  type BotRolePreset,
  CURATED_BOT_AVATARS,
  formatHarnessEngineLabel,
  HARNESS_ENGINES,
  type HarnessEngineOption,
  resolveMcpServerHealth,
  slugifyBotName,
} from "./botsData";
import { bt } from "./botsI18n";

const QUICK_AVATAR_EMOJIS: readonly string[] = CURATED_BOT_AVATARS;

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
  mcpServers: readonly McpServerSummary[] = [],
): BotPluginBindingInput[] {
  const recByPlugin = new Map(
    preset.recommendedCapabilities.map((cap) => [cap.pluginId, cap]),
  );
  const specByPlugin = new Map(
    BOT_FULL_CAPABILITY_MATRIX.map((spec) => [spec.pluginId, spec]),
  );
  const mcpByPluginId = new Map(
    mcpServers.map((srv) => [`mcp:${srv.id}`, srv]),
  );
  const result: BotPluginBindingInput[] = [];

  for (const pluginId of selectedIds) {
    const spec = specByPlugin.get(pluginId);
    if (spec) {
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
      continue;
    }
    if (mcpByPluginId.has(pluginId)) {
      result.push({
        plugin_id: pluginId,
        plugin_driver: "mcp",
        allowed_capabilities: ["read", "invoke"],
        required_role: "member",
        hitl_required: true,
        enabled: true,
      });
    }
  }
  return result;
}

export interface CreateBotDialogProps {
  open: boolean;
  onClose: () => void;
  onCreate: (payload: CreateBotRequest) => Promise<void>;
  gatewayModels?: GatewayModelItem[];
  mcpServers?: McpServerSummary[];
  onCreateWithBindings?: (
    req: CreateBotRequest,
    bindings: BotPluginBindingInput[],
  ) => Promise<void>;
  initialPresetId?: string | null;
}

export function CreateBotDialog(props: CreateBotDialogProps): JSX.Element {
  return (
    <If when={props.open}>
      <CreateBotDialogInner
        onClose={props.onClose}
        onCreate={props.onCreate}
        gatewayModels={props.gatewayModels}
        mcpServers={props.mcpServers}
        onCreateWithBindings={props.onCreateWithBindings}
        initialPresetId={props.initialPresetId}
      />
    </If>
  );
}

interface CreateBotDialogInnerProps {
  onClose: () => void;
  onCreate: (payload: CreateBotRequest) => Promise<void>;
  gatewayModels?: GatewayModelItem[];
  mcpServers?: McpServerSummary[];
  onCreateWithBindings?: (
    req: CreateBotRequest,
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
  const selectedCapIds = signal<string[]>([
    "core.memory",
    ...initial.recommendedCapabilities.map((c) => c.pluginId),
  ]);
  const showAdvanced = signal(false);
  const submitting = signal(false);
  const errorMsg = signal<string | null>(null);
  const isEn = () => resolvedLocale() === "en";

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
    selectedCapIds.set([
      "core.memory",
      ...preset.recommendedCapabilities.map((c) => c.pluginId),
    ]);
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
      if (!trimmedName) errorMsg.set(bt("wizard.nameRequired"));
      return;
    }
    const finalSlug = (slug().trim() || slugifyBotName(trimmedName)).replace(/^@+/, "");
    const req: CreateBotRequest = {
      name: trimmedName,
      slug: finalSlug,
      description: description().trim(),
      harness_engine: engine(),
      model: selectedModelId() || null,
      avatar_emoji: avatarEmoji().trim() || null,
      system_prompt: systemPrompt().trim() || description().trim(),
      enabled: true,
    };
    const bindings = buildBindingsFromSelection(
      activePreset(),
      selectedCapIds(),
      props.mcpServers ?? [],
    );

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
      errorMsg.set(err instanceof Error ? err.message : bt("wizard.createFailed"));
    } finally {
      submitting.set(false);
    }
  };

  return (
    <ToneDialog
      open={true}
      title={bt("wizard.title")}
      description={bt("wizard.subtitle")}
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
                    style={MOTION.press}
                    onPress={() => applyPreset(preset())}
                    class={`flex-1 rounded-[10px] border px-2.5 py-2 items-start gap-0.5 active:scale-[0.98] ${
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
                    <Text class="text-xs text-ink-tertiary">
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

        {/* ZC-22: Per-Bot Dedicated Model Selector (defaults to global role policy) */}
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
                label={bt("wizard.modelPolicyDefault")}
                testID="bots-create-model-default"
                onPress={() => selectedModelId.set(null)}
              />
              <Each of={props.gatewayModels ?? []} key={(m) => m.id}>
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

        {/* Recommended Capability Pack Chips (core.memory pinned at top + dynamic PG17 MCP) */}
        <View class="gap-1.5" testID="bots-create-capabilities-section">
          <View class="flex-row items-center justify-between">
            <Text class="text-xs font-medium text-ink-secondary">
              {bt("wizard.recommendedCaps")}
            </Text>
            <Text class="text-xs text-ink-tertiary tabular-nums">
              {bt("wizard.selectedCount", { count: selectedCapIds().length })}
            </Text>
          </View>
          <View class="flex-row flex-wrap items-center gap-1.5">
            <Each of={BOT_FULL_CAPABILITY_MATRIX} key={(c) => c.pluginId}>
              {(cap) => {
                const picked = () => selectedCapIds().includes(cap().pluginId);
                const hitlHint = () =>
                  activePreset().recommendedCapabilities.some(
                    (rc) => rc.pluginId === cap().pluginId && rc.hitlRequired,
                  );
                const displayLabel = () =>
                  isEn() && cap().labelEn ? cap().labelEn! : cap().label;
                return (
                  <Button
                    selected={picked()}
                    testID={`bots-create-cap-${cap().pluginId}`}
                    style={MOTION.press}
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
                      {displayLabel()}
                    </Text>
                    <If when={picked() && hitlHint()}>
                      <Text class="text-xs text-ink-tertiary">{bt("wizard.hitlTag")}</Text>
                    </If>
                  </Button>
                );
              }}
            </Each>

            <Each of={props.mcpServers ?? []} key={(srv) => srv.id}>
              {(srv) => {
                const pluginId = () => `mcp:${srv().id}`;
                const picked = () => selectedCapIds().includes(pluginId());
                const health = () => resolveMcpServerHealth(srv());
                const dotClass = () =>
                  health() === "healthy"
                    ? "bg-added"
                    : health() === "circuit_open"
                      ? "bg-destructive"
                      : health() === "degraded"
                        ? "bg-warning"
                        : "bg-ink-tertiary";
                return (
                  <Button
                    selected={picked()}
                    testID={`bots-create-cap-mcp-${srv().id}`}
                    style={MOTION.press}
                    onPress={() => toggleCapability(pluginId())}
                    class={`rounded-full border px-2.5 py-1 flex-row items-center gap-1.5 ${
                      picked()
                        ? "bg-tint-strong border-outline"
                        : "bg-tint-field border-border hover:bg-tint-strong"
                    }`}
                  >
                    <View class={`h-1.5 w-1.5 rounded-full shrink-0 ${dotClass()}`} />
                    <Text
                      class={`text-xs ${
                        picked() ? "font-medium text-foreground" : "text-ink-secondary"
                      }`}
                    >
                      {`MCP · ${srv().name}`}
                    </Text>
                    <Text class="text-xs text-ink-tertiary tabular-nums">
                      {`(${srv().discovered_tools.length})`}
                    </Text>
                  </Button>
                );
              }}
            </Each>
          </View>
        </View>

        {/* Collapsible Advanced Configuration */}
        <View class="gap-2">
          <Button
            testID="bots-create-advanced-toggle"
            style={MOTION.hover}
            onPress={() => showAdvanced.update((v) => !v)}
            class="flex-row items-center gap-1.5 self-start rounded-[8px] px-1.5 py-1 hover:bg-tint-field"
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
              class="gap-3 rounded-[10px] bg-tint-group p-3"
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
                      style={MOTION.press}
                      onPress={() => avatarEmoji.set("")}
                      class="px-1.5 py-0.5 rounded-[6px] hover:bg-tint-strong"
                    >
                      <Text class="text-xs text-ink-tertiary">{bt("wizard.useInitial")}</Text>
                    </Button>
                  </If>
                </View>
                <View class="flex-row flex-wrap items-center gap-1.5">
                  <Each of={QUICK_AVATAR_EMOJIS} key={(em) => em}>
                    {(em) => {
                      const active = () => avatarEmoji() === em();
                      return (
                        <Button
                          selected={active()}
                          testID={`bots-create-emoji-${em()}`}
                          style={MOTION.press}
                          onPress={() => avatarEmoji.set(em())}
                          class={`h-7 w-7 rounded-[8px] border items-center justify-center ${
                            active()
                              ? "bg-tint-strong border-outline"
                              : "bg-surface border-border hover:bg-tint-field"
                          }`}
                        >
                          <Text class="text-sm">{em()}</Text>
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
                placeholder={bt("wizard.promptPlaceholder")}
                multiline={true}
                inputClass="min-h-[68px]"
                testID="bots-create-prompt-input"
                onChange={(v) => systemPrompt.set(v)}
              />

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
      if (!trimmed) errorMsg.set(bt("room.titleRequired"));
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
      errorMsg.set(err instanceof Error ? err.message : bt("room.createFailed"));
    } finally {
      submitting.set(false);
    }
  };

  return (
    <ToneDialog
      open={true}
      title={bt("roster.newRoom")}
      description={bt("room.desc")}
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
            label={bt("room.submit")}
            busy={submitting()}
            disabled={title().trim().length === 0}
            testID="bots-create-room-submit"
            onPress={() => void handleSubmit()}
          />
        </>
      }
    >
      <ToneInput
        label={bt("room.titleLabel")}
        value={title()}
        placeholder={bt("room.titlePlaceholder")}
        autoFocus={true}
        testID="bots-room-title-input"
        onChange={(v) => title.set(v)}
        onSubmit={() => void handleSubmit()}
      />

      <View class="gap-1.5">
        <Text class="text-xs font-medium text-ink-secondary">
          {bt("room.participantsLabel")}
        </Text>
        <If
          when={props.bots.length > 0}
          else={
            <Text class="text-xs text-ink-tertiary">
              {bt("room.noBotsHint")}
            </Text>
          }
        >
          <Scroll class="max-h-[180px]" contentClass="gap-1.5">
            <Each of={props.bots} key={(b) => b.id}>
              {(bot) => {
                const picked = () => selectedIds().includes(bot().id);
                const glyph = () =>
                  bot().avatar_emoji?.trim() ||
                  (bot().name.trim().slice(0, 1).toUpperCase() || "?");
                return (
                  <Button
                    selected={picked()}
                    testID={`bots-room-pick-${bot().id}`}
                    style={MOTION.press}
                    onPress={() => toggleBot(bot().id)}
                    class={`w-full flex-row items-center justify-between rounded-[10px] border px-3 py-2 ${
                      picked()
                        ? "bg-tint-strong border-outline"
                        : "bg-tint-field border-border hover:bg-tint-strong"
                    } ${bot().enabled ? "" : "opacity-60"}`}
                  >
                    <View class="flex-row items-center gap-2 min-w-0 flex-1">
                      <View class="h-6 w-6 rounded-full bg-tint-group items-center justify-center shrink-0">
                        <Text class="text-xs">{glyph()}</Text>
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
          class="gap-1.5 rounded-[10px] bg-tint-group p-2.5"
        >
          <View class="gap-0.5">
            <Text class="text-xs font-medium text-ink-secondary">
              {bt("room.summarizerLabel")}
            </Text>
            <Text class="text-xs text-ink-tertiary">
              {bt("room.summarizerHint")}
            </Text>
          </View>
          <View class="flex-row flex-wrap items-center gap-1.5">
            <ToneButton
              size="sm"
              variant="secondary"
              selected={summarizerBotId() === null}
              label={bt("room.summarizerNone")}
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
