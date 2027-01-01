/**
 * BotsDialogs — 30-second minimal creation modals (`CreateBotDialog` & `CreateRoomDialog`).
 * Strictly adheres to NSH v0.12 rules: no props destructuring, per-field `signal("")`,
 * IME-guarded `ToneInput`, and `<If when={props.open}>` conditional mounting.
 */
import { type JSX, Scroll, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import type { BotSummary, CreateBotThreadRequest } from "../../lib/types";
import {
  EngineIcon,
  MOTION,
  ToneBadge,
  ToneButton,
  ToneDialog,
  ToneIcon,
  ToneInput,
  ToneSwitch,
} from "../../ui";
import {
  BOT_ROLE_PRESETS,
  type BotRolePreset,
  type CreateBotPayloadWithHarness,
  formatHarnessEngineLabel,
  formatLocalHarnessLabel,
  HARNESS_ENGINES,
  type HarnessEngineOption,
  LOCAL_HARNESS_KINDS,
  localHarnessEngineIconId,
  type LocalHarnessKind,
  serializeLocalHarnessBinding,
  slugifyBotName,
} from "./botsData";

export interface CreateBotDialogProps {
  open: boolean;
  onClose: () => void;
  onCreate: (payload: CreateBotPayloadWithHarness) => Promise<void>;
}

export function CreateBotDialog(props: CreateBotDialogProps): JSX.Element {
  return (
    <If when={props.open}>
      <CreateBotDialogInner onClose={props.onClose} onCreate={props.onCreate} />
    </If>
  );
}

interface CreateBotDialogInnerProps {
  onClose: () => void;
  onCreate: (payload: CreateBotPayloadWithHarness) => Promise<void>;
}

function CreateBotDialogInner(props: CreateBotDialogInnerProps): JSX.Element {
  const initial = BOT_ROLE_PRESETS[0];
  const selectedPresetId = signal<BotRolePreset["id"]>(initial.id);
  const name = signal(initial.defaultName);
  const description = signal(initial.description);
  const slug = signal(initial.defaultSlug);
  const slugEdited = signal(false);
  const engine = signal<HarnessEngineOption>(initial.defaultEngine);
  const systemPrompt = signal(initial.systemPrompt);
  const showAdvanced = signal(false);

  // Local Compute-Node Harness Routing Binding (ROADMAP §7 P1-1)
  const localBindingEnabled = signal(false);
  const localHarnessKind = signal<LocalHarnessKind>("zeroclaw");
  const computeNodeId = signal("");
  const workspaceDir = signal("");
  const fallbackToCloud = signal(true);

  const submitting = signal(false);
  const errorMsg = signal<string | null>(null);

  const applyPreset = (preset: BotRolePreset) => {
    selectedPresetId.set(preset.id);
    name.set(preset.defaultName);
    description.set(preset.description);
    slug.set(preset.defaultSlug);
    slugEdited.set(false);
    engine.set(preset.defaultEngine);
    systemPrompt.set(preset.systemPrompt);
    errorMsg.set(null);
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
    });
    submitting.set(true);
    errorMsg.set(null);
    try {
      await props.onCreate({
        name: trimmedName,
        slug: finalSlug,
        description: description().trim(),
        harness_engine: engine(),
        system_prompt: systemPrompt().trim() || description().trim(),
        enabled: true,
        ...(localBinding ? { local_harness_binding: localBinding } : {}),
      });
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
      title="新建 AI 同事"
      description="选一套角色预设，30 秒创建可 @ 协作的具名同事。"
      testID="bots-create-bot-dialog"
      widthClass="w-[520px]"
      onClose={props.onClose}
      footer={
        <>
          <ToneButton
            variant="ghost"
            label="取消"
            testID="bots-create-bot-cancel"
            onPress={props.onClose}
          />
          <ToneButton
            variant="primary"
            label="创建同事"
            busy={submitting()}
            disabled={name().trim().length === 0}
            testID="bots-create-bot-submit"
            onPress={() => void handleSubmit()}
          />
        </>
      }
    >
      <View class="gap-1.5">
        <Text class="text-xs font-medium text-ink-secondary">角色预设</Text>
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
                  <Text
                    class={`text-xs font-medium ${
                      active() ? "text-foreground" : "text-ink-secondary"
                    }`}
                  >
                    {preset().label}
                  </Text>
                  <Text class="text-[11px] text-ink-tertiary">
                    {formatHarnessEngineLabel(preset().defaultEngine)}
                  </Text>
                </Button>
              );
            }}
          </Each>
        </View>
      </View>

      <ToneInput
        label="名字"
        value={name()}
        placeholder="例如：研发搭子"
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
        label="一句话职责"
        value={description()}
        placeholder="例如：代码审查、架构排查与工程落地"
        testID="bots-create-desc-input"
        onChange={(v) => description.set(v)}
        onSubmit={() => void handleSubmit()}
      />

      {/* Local Compute-Node Harness Routing Binding Section */}
      <View
        testID="bots-create-local-harness-section"
        class="gap-2.5 rounded-[12px] border border-border bg-tint-group p-3"
      >
        <View class="flex-row items-center justify-between gap-2">
          <View class="gap-0.5 flex-1">
            <Text class="text-xs font-medium text-foreground">本机算力执行器绑定</Text>
            <Text class="text-[11px] text-ink-tertiary">
              云端默认直接对话，或绑定本机 Harness 经 L1 HITL 审批执行代码任务
            </Text>
          </View>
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
            label="指定本机 Harness"
            testID="bots-create-routing-local"
            onPress={() => localBindingEnabled.set(true)}
          />
        </View>

        <If when={localBindingEnabled()}>
          <View testID="bots-create-local-harness-fields" class="gap-2.5 pt-0.5">
            <View class="gap-1.5">
              <Text class="text-xs font-medium text-ink-secondary">本机执行器（内置 ZeroClaw 置顶）</Text>
              <View class="flex-row flex-wrap items-center gap-1.5">
                <Each of={LOCAL_HARNESS_KINDS} key={(k) => k}>
                  {(kind) => {
                    const active = () => localHarnessKind() === kind();
                    return (
                      <Button
                        selected={active()}
                        testID={`bots-create-local-harness-${kind()}`}
                        style={MOTION.press}
                        onPress={() => localHarnessKind.set(kind())}
                        class={`flex-row items-center gap-1.5 rounded-[8px] border px-2.5 py-1.5 active:scale-[0.98] ${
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

            <ToneInput
              label="目标计算节点 ID"
              value={computeNodeId()}
              placeholder="例如：desktop-mac-studio（留空则执行时指定）"
              testID="bots-create-local-node-input"
              onChange={(v) => computeNodeId.set(v)}
            />

            <ToneInput
              label="工作区目录"
              value={workspaceDir()}
              placeholder="例如：services/api（须位于节点已授权根目录内）"
              testID="bots-create-local-workdir-input"
              onChange={(v) => workspaceDir.set(v)}
            />

            <View class="flex-row items-center justify-between gap-2 pt-0.5">
              <View class="gap-0.5 flex-1 pr-2">
                <Text class="text-xs font-medium text-foreground">节点离线时自动回退云端</Text>
                <Text class="text-[11px] text-ink-tertiary">
                  关闭后，节点离线将暂停执行以避免静默降级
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
          <Text class="text-xs font-medium text-ink-secondary">高级选项（呼叫标识 / 引擎）</Text>
        </Button>

        <If when={showAdvanced()}>
          <View testID="bots-create-advanced-section" class="gap-3 rounded-[10px] bg-tint-group p-3">
            <ToneInput
              label="呼叫标识（@）"
              value={slug()}
              placeholder="dev-buddy"
              testID="bots-create-slug-input"
              onChange={(v) => {
                slugEdited.set(true);
                slug.set(v);
              }}
            />

            <View class="gap-1.5">
              <Text class="text-xs font-medium text-ink-secondary">执行引擎</Text>
              <View class="flex-row flex-wrap items-center gap-1.5">
                <Each of={HARNESS_ENGINES} key={(e) => e}>
                  {(eng) => (
                    <ToneButton
                      size="sm"
                      variant="secondary"
                      selected={engine() === eng()}
                      label={formatHarnessEngineLabel(eng())}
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
    </ToneDialog>
  );
}

export interface CreateRoomDialogProps {
  open: boolean;
  bots: BotSummary[];
  onClose: () => void;
  onCreate: (payload: CreateBotThreadRequest) => Promise<void>;
}

export function CreateRoomDialog(props: CreateRoomDialogProps): JSX.Element {
  return (
    <If when={props.open}>
      <CreateRoomDialogInner
        bots={props.bots}
        onClose={props.onClose}
        onCreate={props.onCreate}
      />
    </If>
  );
}

interface CreateRoomDialogInnerProps {
  bots: BotSummary[];
  onClose: () => void;
  onCreate: (payload: CreateBotThreadRequest) => Promise<void>;
}

function CreateRoomDialogInner(props: CreateRoomDialogInnerProps): JSX.Element {
  const title = signal("");
  const selectedIds = signal<string[]>(
    props.bots
      .filter((b) => b.enabled)
      .slice(0, 2)
      .map((b) => b.id),
  );
  const submitting = signal(false);
  const errorMsg = signal<string | null>(null);

  const toggleBot = (botId: string) => {
    selectedIds.update((prev) =>
      prev.includes(botId) ? prev.filter((id) => id !== botId) : [...prev, botId],
    );
  };

  const handleSubmit = async () => {
    const trimmed = title().trim();
    if (!trimmed || submitting()) {
      if (!trimmed) errorMsg.set("请输入协作房间名称");
      return;
    }
    submitting.set(true);
    errorMsg.set(null);
    try {
      await props.onCreate({
        title: trimmed,
        participant_bot_ids: selectedIds(),
      });
      props.onClose();
    } catch (err) {
      errorMsg.set(err instanceof Error ? err.message : "创建房间失败");
    } finally {
      submitting.set(false);
    }
  };

  return (
    <ToneDialog
      open={true}
      title="新建协作房间"
      description="拉入多位 AI 同事，在统一上下文中通过 @同事名 或 @all 协同。"
      testID="bots-create-room-dialog"
      widthClass="w-[460px]"
      onClose={props.onClose}
      footer={
        <>
          <ToneButton
            variant="ghost"
            label="取消"
            testID="bots-create-room-cancel"
            onPress={props.onClose}
          />
          <ToneButton
            variant="primary"
            label="创建房间"
            busy={submitting()}
            disabled={title().trim().length === 0}
            testID="bots-create-room-submit"
            onPress={() => void handleSubmit()}
          />
        </>
      }
    >
      <ToneInput
        label="房间名称"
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
          else={<Text class="text-xs text-ink-tertiary">当前空间暂无 AI 同事，创建后可随时补充。</Text>}
        >
          <Scroll class="max-h-[180px]" contentClass="gap-1.5">
            <Each of={props.bots} key={(b) => b.id}>
              {(bot) => {
                const picked = () => selectedIds().includes(bot().id);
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
                    }`}
                  >
                    <View class="flex-row items-center gap-2 min-w-0 flex-1">
                      <View
                        class={`h-2 w-2 rounded-full shrink-0 ${
                          bot().enabled ? "bg-added" : "bg-ink-tertiary"
                        }`}
                      />
                      <Text class="text-sm font-medium text-foreground truncate">{bot().name}</Text>
                      <Text class="text-xs text-ink-tertiary truncate">{`@${bot().slug}`}</Text>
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

      <If when={Boolean(errorMsg())}>
        <Text class="text-xs text-destructive">{errorMsg() ?? ""}</Text>
      </If>
    </ToneDialog>
  );
}
