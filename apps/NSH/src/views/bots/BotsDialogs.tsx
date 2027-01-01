/**
 * BotsDialogs — 30-second minimal creation modals (`CreateBotDialog` & `CreateRoomDialog`).
 * Strictly adheres to NSH v0.12 rules: no props destructuring, per-field `signal("")`,
 * IME-guarded `ToneInput`, and `<If when={props.open}>` conditional mounting.
 */
import { type JSX, Scroll, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import type { BotSummary, CreateBotRequest, CreateBotThreadRequest } from "../../lib/types";
import { MOTION, ToneBadge, ToneButton, ToneDialog, ToneIcon, ToneInput } from "../../ui";
import {
  BOT_ROLE_PRESETS,
  type BotLocalProjectBinding,
  type BotRolePreset,
  clampMaxConcurrentTasks,
  type CreateBotRequestWithHarness,
  formatHarnessEngineLabel,
  formatWorktreeModeLabel,
  HARNESS_ENGINES,
  type HarnessEngineOption,
  type LocalProjectAccessMode,
  slugifyBotName,
  validateBotLocalProjectPath,
  WORKTREE_MODE_OPTIONS,
  type WorktreeModeOption,
} from "./botsData";

export interface CreateBotDialogProps {
  open: boolean;
  availableNodes?: readonly string[];
  trustedFolders?: readonly string[] | null;
  onClose: () => void;
  onCreate: (payload: CreateBotRequest) => Promise<void>;
}

export function CreateBotDialog(props: CreateBotDialogProps): JSX.Element {
  return (
    <If when={props.open}>
      <CreateBotDialogInner
        availableNodes={props.availableNodes}
        trustedFolders={props.trustedFolders}
        onClose={props.onClose}
        onCreate={props.onCreate}
      />
    </If>
  );
}

interface CreateBotDialogInnerProps {
  availableNodes?: readonly string[];
  trustedFolders?: readonly string[] | null;
  onClose: () => void;
  onCreate: (payload: CreateBotRequest) => Promise<void>;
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
  const boundNodeSlug = signal("");
  const worktreeMode = signal<WorktreeModeOption>("side_by_side");
  const maxConcurrentTasks = signal(3);
  const localProjects = signal<BotLocalProjectBinding[]>([]);
  const projectPathInput = signal("");
  const projectAccessDraft = signal<LocalProjectAccessMode>("read_only");
  const projectError = signal<string | null>(null);
  const showAdvanced = signal(false);
  const submitting = signal(false);
  const errorMsg = signal<string | null>(null);

  const handleAddProject = () => {
    const check = validateBotLocalProjectPath(projectPathInput(), props.trustedFolders);
    if (!check.valid) {
      projectError.set(check.reason ?? "目录校验未通过");
      return;
    }
    const existing = localProjects();
    if (existing.some((p) => p.path === check.normalized)) {
      projectError.set("该目录已在授权列表中");
      return;
    }
    localProjects.set([...existing, { path: check.normalized, access: projectAccessDraft() }]);
    projectPathInput.set("");
    projectError.set(null);
  };

  const handleRemoveProject = (targetPath: string) => {
    localProjects.update((rows) => rows.filter((r) => r.path !== targetPath));
  };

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
    submitting.set(true);
    errorMsg.set(null);
    try {
      const trimmedNode = boundNodeSlug().trim();
      const payload: CreateBotRequestWithHarness = {
        name: trimmedName,
        slug: finalSlug,
        description: description().trim(),
        harness_engine: engine(),
        system_prompt: systemPrompt().trim() || description().trim(),
        enabled: true,
        ...(trimmedNode ? { bound_node_slug: trimmedNode } : {}),
        ...(localProjects().length > 0 ? { local_projects_json: localProjects() } : {}),
        worktree_mode: worktreeMode(),
        max_concurrent_tasks: clampMaxConcurrentTasks(maxConcurrentTasks()),
      };
      await props.onCreate(payload);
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
      widthClass="w-[500px]"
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
            高级选项（呼叫标识 / 引擎 / 本机 Harness）
          </Text>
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

            <ToneInput
              label="绑定本机算力节点（可选）"
              value={boundNodeSlug()}
              placeholder="留空走云端 Space，或填节点标识如 mac-studio"
              testID="bots-create-node-input"
              onChange={(v) => boundNodeSlug.set(v)}
            />

            <If when={(props.availableNodes?.length ?? 0) > 0}>
              <View class="flex-row flex-wrap items-center gap-1.5">
                <Each of={props.availableNodes ?? []} key={(n) => n}>
                  {(node) => (
                    <ToneButton
                      size="sm"
                      variant="secondary"
                      selected={boundNodeSlug() === node()}
                      label={node()}
                      testID={`bots-create-node-pick-${node()}`}
                      onPress={() => boundNodeSlug.set(node())}
                    />
                  )}
                </Each>
              </View>
            </If>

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
                        testID={`bots-create-wt-${mode()}`}
                        onPress={() => worktreeMode.set(mode())}
                      />
                    )}
                  </Each>
                </View>
              </View>

              <View class="gap-1 items-end">
                <Text class="text-xs font-medium text-ink-secondary">并发席位</Text>
                <View class="flex-row items-center gap-1.5">
                  <ToneButton
                    size="sm"
                    variant="secondary"
                    label="-"
                    disabled={maxConcurrentTasks() <= 1}
                    testID="bots-create-concurrency-dec"
                    onPress={() => maxConcurrentTasks.update((n) => clampMaxConcurrentTasks(n - 1))}
                  />
                  <Text class="text-xs font-medium text-foreground tabular-nums w-[20px] text-center">
                    {String(maxConcurrentTasks())}
                  </Text>
                  <ToneButton
                    size="sm"
                    variant="secondary"
                    label="+"
                    disabled={maxConcurrentTasks() >= 16}
                    testID="bots-create-concurrency-inc"
                    onPress={() => maxConcurrentTasks.update((n) => clampMaxConcurrentTasks(n + 1))}
                  />
                </View>
              </View>
            </View>

            <View class="gap-1.5">
              <Text class="text-xs font-medium text-ink-secondary">
                授权本机目录（FolderTrustStore 校验）
              </Text>
              <View class="flex-row items-center gap-1.5">
                <View class="flex-1">
                  <ToneInput
                    value={projectPathInput()}
                    placeholder="/Users/you/workspace/repo"
                    testID="bots-create-project-input"
                    onChange={(v) => {
                      projectPathInput.set(v);
                      if (projectError()) projectError.set(null);
                    }}
                    onSubmit={handleAddProject}
                  />
                </View>
                <ToneButton
                  size="sm"
                  variant="secondary"
                  label={projectAccessDraft() === "edit" ? "可编辑" : "只读"}
                  testID="bots-create-project-access-toggle"
                  onPress={() =>
                    projectAccessDraft.update((m) => (m === "edit" ? "read_only" : "edit"))
                  }
                />
                <ToneButton
                  size="sm"
                  variant="secondary"
                  label="添加"
                  testID="bots-create-project-add"
                  onPress={handleAddProject}
                />
              </View>
              <If when={Boolean(projectError())}>
                <Text testID="bots-create-project-error" class="text-xs text-destructive">
                  {projectError() ?? ""}
                </Text>
              </If>
              <If when={localProjects().length > 0}>
                <View class="gap-1">
                  <Each of={localProjects()} key={(item) => item.path}>
                    {(item) => (
                      <View class="flex-row items-center justify-between gap-2 rounded-[8px] bg-tint-field px-2.5 py-1.5">
                        <Text class="text-xs text-foreground truncate flex-1">{item().path}</Text>
                        <ToneBadge
                          label={item().access === "edit" ? "可编辑" : "只读"}
                          tone={item().access === "edit" ? "accent" : "neutral"}
                        />
                        <ToneButton
                          size="sm"
                          variant="ghost"
                          label="移除"
                          onPress={() => handleRemoveProject(item().path)}
                        />
                      </View>
                    )}
                  </Each>
                </View>
              </If>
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
