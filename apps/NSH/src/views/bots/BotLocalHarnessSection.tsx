/**
 * BotLocalHarnessSection — Unified authoritative "本机算力挂载" configuration section
 * shared by `BotsDrawer` (`testIDPrefix="bots-drawer"`) and `CreateBotDialog` (`testIDPrefix="bots-create"`).
 * Backed 100% by the unified `LocalHarnessBinding` DTO (`harness`, `compute_node_id`, `workspace_dir`,
 * `fallback_to_cloud`, `worktree_mode`, `max_concurrent_tasks`) and live `available_nodes`.
 *
 * Strictly follows NSH v0.12 rules (no props destructuring, PascalCase tags, zero hardcoded px text sizes,
 * semantic radii, `resolveMotionStyle`, zero raw Unicode UI glyphs).
 */
import { computed, type JSX, Text, View } from "nsh";
import { Button } from "nsh/base";
import {
  EngineIcon,
  MOTION,
  resolveMotionStyle,
  ToneBadge,
  ToneButton,
  ToneInput,
  ToneSwitch,
} from "../../ui";
import {
  type BotComputeNodeOption,
  type BotHarnessStatus,
  clampMaxConcurrentTasks,
  formatLocalHarnessBadge,
  formatLocalHarnessLabel,
  formatWorktreeModeLabel,
  LOCAL_HARNESS_KINDS,
  type LocalHarnessBinding,
  localHarnessEngineIconId,
  type LocalHarnessKind,
  mergeComputeNodeOptions,
  WORKTREE_MODE_OPTIONS,
  type WorktreeModeOption,
} from "./botsData";

export interface BotLocalHarnessSectionProps {
  testIDPrefix: "bots-drawer" | "bots-create";
  enabled: boolean;
  harnessKind: LocalHarnessKind;
  computeNodeId: string;
  workspaceDir: string;
  fallbackToCloud: boolean;
  worktreeMode: WorktreeModeOption;
  maxConcurrentTasks: number;
  availableComputeNodes?: readonly BotComputeNodeOption[];
  availableNodes?: readonly string[];
  /** Optional saved binding & live status (shown in Settings drawer header & footer). */
  savedBinding?: LocalHarnessBinding | null;
  harnessStatus?: BotHarnessStatus | null;
  harnessStatusLoading?: boolean;
  onChangeEnabled: (next: boolean) => void;
  onChangeHarnessKind: (next: LocalHarnessKind) => void;
  onChangeComputeNodeId: (next: string) => void;
  onChangeWorkspaceDir: (next: string) => void;
  onChangeFallbackToCloud: (next: boolean) => void;
  onChangeWorktreeMode: (next: WorktreeModeOption) => void;
  onChangeMaxConcurrentTasks: (next: number) => void;
}

export function BotLocalHarnessSection(props: BotLocalHarnessSectionProps): JSX.Element {
  const resolvedAvailableNodes = computed<BotComputeNodeOption[]>(() =>
    mergeComputeNodeOptions(props.harnessStatus?.available_nodes, [
      ...(props.availableComputeNodes ?? []),
      ...(props.availableNodes ?? []),
    ]),
  );

  const selectedComputeNodeOption = computed<BotComputeNodeOption | null>(() => {
    const nodes = resolvedAvailableNodes();
    if (nodes.length === 0) return null;
    const slug = props.computeNodeId.trim();
    if (slug) {
      return nodes.find((n) => n.slug === slug) ?? null;
    }
    return nodes.find((n) => n.online) ?? nodes[0] ?? null;
  });

  const quickPickAllowedRoots = computed<string[]>(
    () => selectedComputeNodeOption()?.allowed_roots ?? [],
  );

  const badgeInfo = computed(() =>
    formatLocalHarnessBadge(props.savedBinding, props.harnessStatus),
  );

  return (
    <View
      testID={`${props.testIDPrefix}-local-harness-section`}
      class="gap-3 rounded-lg border border-border bg-tint-group p-3 mt-1"
    >
      <View class="flex-row items-center justify-between gap-2">
        <Text class="text-base font-medium text-foreground">本机算力挂载</Text>
        <If
          when={Boolean(badgeInfo())}
          else={
            <If when={Boolean(props.harnessStatusLoading)}>
              <Text class="text-sm text-ink-tertiary">检测节点中…</Text>
            </If>
          }
        >
          <ToneBadge
            label={badgeInfo()?.shortLabel ?? ""}
            tone={badgeInfo()?.tone ?? "neutral"}
          />
        </If>
      </View>

      <View class="flex-row items-center gap-1.5">
        <ToneButton
          size="sm"
          variant="secondary"
          selected={!props.enabled}
          label="云端默认"
          testID={`${props.testIDPrefix}-routing-cloud`}
          onPress={() => props.onChangeEnabled(false)}
        />
        <ToneButton
          size="sm"
          variant="secondary"
          selected={props.enabled}
          label="挂载本机算力"
          testID={`${props.testIDPrefix}-routing-local`}
          onPress={() => props.onChangeEnabled(true)}
        />
      </View>

      <If when={props.enabled}>
        <View testID={`${props.testIDPrefix}-local-harness-fields`} class="gap-3">
          <View class="gap-1.5">
            <Text class="text-base font-medium text-ink-secondary">本机执行器</Text>
            <View class="flex-row flex-wrap items-center gap-1.5">
              <Each of={LOCAL_HARNESS_KINDS} key={(k) => k}>
                {(kind) => {
                  const active = () => props.harnessKind === kind();
                  const installedOnNode = () =>
                    Boolean(
                      selectedComputeNodeOption()?.installed_harnesses?.some(
                        (h) => h.toLowerCase() === kind(),
                      ),
                    );
                  return (
                    <Button
                      selected={active()}
                      testID={`${props.testIDPrefix}-local-harness-${kind()}`}
                      style={resolveMotionStyle(MOTION.press)}
                      onPress={() => props.onChangeHarnessKind(kind())}
                      class={`flex-row items-center gap-1.5 rounded-md border px-2.5 py-1.5 active:scale-[0.98] ${
                        active()
                          ? "bg-tint-strong border-outline"
                          : "bg-background border-border hover:bg-tint-field"
                      }`}
                    >
                      <EngineIcon engineId={localHarnessEngineIconId(kind())} size={13} />
                      <Text
                        class={`text-base ${
                          active() ? "font-medium text-foreground" : "text-ink-secondary"
                        }`}
                      >
                        {formatLocalHarnessLabel(kind())}
                      </Text>
                      <If when={installedOnNode()}>
                        <View class="w-1.5 h-1.5 rounded-full bg-added" />
                      </If>
                    </Button>
                  );
                }}
              </Each>
            </View>
          </View>

          <View class="gap-1.5">
            <Text class="text-base font-medium text-ink-secondary">目标计算节点</Text>
            <View
              testID={`${props.testIDPrefix}-local-node-picker`}
              class="flex-row flex-wrap items-center gap-1.5"
            >
              <Button
                selected={!props.computeNodeId.trim()}
                testID={`${props.testIDPrefix}-local-node-auto`}
                style={resolveMotionStyle(MOTION.press)}
                onPress={() => props.onChangeComputeNodeId("")}
                class={`flex-row items-center gap-1.5 rounded-md border px-2.5 py-1.5 active:scale-[0.98] ${
                  !props.computeNodeId.trim()
                    ? "bg-tint-strong border-outline"
                    : "bg-background border-border hover:bg-tint-field"
                }`}
              >
                <View class="w-1.5 h-1.5 rounded-full bg-added" />
                <Text
                  class={`text-base ${
                    !props.computeNodeId.trim()
                      ? "font-medium text-foreground"
                      : "text-ink-secondary"
                  }`}
                >
                  自动匹配在线节点
                </Text>
              </Button>
              <Each of={resolvedAvailableNodes()} key={(n) => n.slug}>
                {(node) => {
                  const selected = () => props.computeNodeId.trim() === node().slug;
                  return (
                    <Button
                      selected={selected()}
                      testID={`${props.testIDPrefix}-local-node-pick-${node().slug}`}
                      style={resolveMotionStyle(MOTION.press)}
                      onPress={() => props.onChangeComputeNodeId(node().slug)}
                      class={`flex-row items-center gap-1.5 rounded-md border px-2.5 py-1.5 active:scale-[0.98] ${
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
                        class={`text-base ${
                          selected() ? "font-medium text-foreground" : "text-ink-secondary"
                        }`}
                      >
                        {node().name}
                      </Text>
                      <If when={node().name !== node().slug}>
                        <Text class="text-xs font-mono text-ink-tertiary">{node().slug}</Text>
                      </If>
                    </Button>
                  );
                }}
              </Each>
            </View>
            <ToneInput
              value={props.computeNodeId}
              placeholder="留空自动匹配在线节点，或手动输入节点 slug"
              testID={`${props.testIDPrefix}-local-node-input`}
              onChange={(v) => props.onChangeComputeNodeId(v)}
            />
          </View>

          <View class="gap-1.5">
            <Text class="text-base font-medium text-ink-secondary">工作区目录</Text>
            <If when={quickPickAllowedRoots().length > 0}>
              <View
                testID={`${props.testIDPrefix}-local-roots-picker`}
                class="flex-row flex-wrap items-center gap-1.5"
              >
                <Each of={quickPickAllowedRoots()} key={(r) => r}>
                  {(root, idx) => {
                    const selected = () => props.workspaceDir.trim() === root();
                    return (
                      <Button
                        selected={selected()}
                        testID={`${props.testIDPrefix}-local-root-pick-${idx()}`}
                        style={resolveMotionStyle(MOTION.press)}
                        onPress={() => props.onChangeWorkspaceDir(root())}
                        class={`rounded-md border px-2.5 py-1.5 active:scale-[0.98] ${
                          selected()
                            ? "bg-tint-strong border-outline"
                            : "bg-background border-border hover:bg-tint-field"
                        }`}
                      >
                        <Text
                          class={`text-sm font-mono ${
                            selected() ? "font-medium text-foreground" : "text-ink-secondary"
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
              value={props.workspaceDir}
              placeholder="例如：services/api（须位于节点已授权根目录内）"
              testID={`${props.testIDPrefix}-local-workdir-input`}
              onChange={(v) => props.onChangeWorkspaceDir(v)}
            />
          </View>

          <View class="flex-row items-center justify-between gap-2">
            <View class="gap-1 flex-1">
              <Text class="text-base text-ink-secondary">Worktree 隔离</Text>
              <View class="flex-row flex-wrap items-center gap-1">
                <Each of={WORKTREE_MODE_OPTIONS} key={(m) => m}>
                  {(mode) => (
                    <ToneButton
                      size="sm"
                      variant="secondary"
                      selected={props.worktreeMode === mode()}
                      label={formatWorktreeModeLabel(mode())}
                      testID={`${props.testIDPrefix}-local-wt-${mode()}`}
                      onPress={() => props.onChangeWorktreeMode(mode())}
                    />
                  )}
                </Each>
              </View>
            </View>

            <View class="gap-1 items-end">
              <Text class="text-base text-ink-secondary">最大并发</Text>
              <View class="flex-row items-center gap-1">
                <ToneButton
                  size="sm"
                  variant="secondary"
                  label="-"
                  disabled={props.maxConcurrentTasks <= 1}
                  testID={`${props.testIDPrefix}-local-concurrency-dec`}
                  onPress={() =>
                    props.onChangeMaxConcurrentTasks(
                      clampMaxConcurrentTasks(props.maxConcurrentTasks - 1),
                    )
                  }
                />
                <Text
                  testID={`${props.testIDPrefix}-local-concurrency-value`}
                  class="text-base font-medium text-foreground tabular-nums min-w-[24px] text-center"
                >
                  {String(props.maxConcurrentTasks)}
                </Text>
                <ToneButton
                  size="sm"
                  variant="secondary"
                  label="+"
                  disabled={props.maxConcurrentTasks >= 16}
                  testID={`${props.testIDPrefix}-local-concurrency-inc`}
                  onPress={() =>
                    props.onChangeMaxConcurrentTasks(
                      clampMaxConcurrentTasks(props.maxConcurrentTasks + 1),
                    )
                  }
                />
              </View>
            </View>
          </View>

          <View class="flex-row items-center justify-between gap-2">
            <View class="gap-0.5 flex-1 pr-2">
              <Text class="text-base font-medium text-foreground">节点离线时自动回退云端</Text>
              <Text class="text-sm text-ink-tertiary">关闭后离线将暂停执行</Text>
            </View>
            <ToneSwitch
              size="sm"
              checked={props.fallbackToCloud}
              accessibilityLabel="节点离线时自动回退云端"
              testID={`${props.testIDPrefix}-local-fallback-switch`}
              onChange={(next) => props.onChangeFallbackToCloud(next)}
            />
          </View>

          <If when={Boolean(props.harnessStatus?.status_message)}>
            <View class="rounded-md bg-background border border-border px-2.5 py-1.5">
              <Text class="text-sm text-ink-secondary">
                {props.harnessStatus?.status_message ?? ""}
              </Text>
            </View>
          </If>
        </View>
      </If>
    </View>
  );
}
