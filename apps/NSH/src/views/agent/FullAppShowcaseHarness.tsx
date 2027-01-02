/**
 * FullAppShowcaseHarness — Full-featured 1280x840 Showcase harness for visual
 * verification and real macOS AppKit E2E screenshot capture (`fullAppShowcase.e2e.test.tsx`).
 *
 * Mounts the REAL `AgentWorkbenchView`, `EffectiveRuntimePane`, `WorktreeInspectorPane`,
 * `BotsView`, `SettingsView`, `HarnessSettingsPane`, `McpInspectorSection`,
 * `UpdaterSection`, `BackupAndSyncSection`, `HomeView`, `ApprovalsView`, and `MeetingsView`
 * inside NSH's authentic theme context (`light` / `dark`), backed by realistic Chinese
 * engineering & product fixtures.
 */
import {
  colorScheme,
  effect,
  type JSX,
  mount,
  Scroll,
  setColorScheme,
  signal,
  Storage,
  Text,
  View,
} from "nsh";
import { Button } from "nsh/base";
import { setNativeBridgeForTest } from "../../lib/native";
import {
  activeServerId,
  dispatchEdgeEvent,
  inspectorOpen,
  navigate,
  servers,
} from "../../lib/store";
import type {
  EdgeEventEnvelope,
  EffectiveRuntimeSnapshot,
  McpServerSummary,
  ServerProfile,
} from "../../lib/types";
import {
  MOTION,
  resolveMotionStyle,
  ToneIcon,
  type ToneIconName,
  ToneToastHost,
  ToneTooltip,
} from "../../ui";
import { AgentWorkbenchView } from "../AgentWorkbenchView";
import { ApprovalsView } from "../ApprovalsView";
import { BotsView } from "../BotsView";
import { HomeView } from "../HomeView";
import { MeetingsView } from "../MeetingsView";
import { SettingsView } from "../SettingsView";
import { BackupAndSyncSection } from "../settings/BackupAndSyncSection";
import { HarnessSettingsPane } from "../settings/HarnessSettingsPane";
import { McpInspectorSection } from "../settings/McpInspectorSection";
import { UpdaterSection } from "../settings/UpdaterSection";
import { createAgentWorkbenchStore, PINNED_THREADS_STORAGE_KEY } from "./agentState";
import { EffectiveRuntimePane } from "./EffectiveRuntimePane";
import { WorktreeInspectorPane } from "./WorktreeAndLimitsPane";

export type FullShowcaseScene =
  | "agent"
  | "runtime_worktree"
  | "bots"
  | "settings_providers"
  | "settings_harness_mcp"
  | "home"
  | "meetings_approvals";

const SHOWCASE_DIFF_PATCH = `diff --git a/server/crates/fdbase-mod-chat/src/service.rs b/server/crates/fdbase-mod-chat/src/service.rs
index 4a21c8e..9f02d11 100644
--- a/server/crates/fdbase-mod-chat/src/service.rs
+++ b/server/crates/fdbase-mod-chat/src/service.rs
@@ -118,4 +118,8 @@ impl ChatService {
         let mut tools = self.resolve_space_tools(space_id).await?;
+        if req.plan_mode {
+            tools = resolve_plan_mode_tools(tools);
+            tracing::info!(space_id = %space_id, "plan mode read-only tool filter applied");
+        }
         Ok(tools)
     }
 }
diff --git a/apps/NSH/src/views/agent/ZCodeComposer.tsx b/apps/NSH/src/views/agent/ZCodeComposer.tsx
index 81cd340..b2f90e4 100644
--- a/apps/NSH/src/views/agent/ZCodeComposer.tsx
+++ b/apps/NSH/src/views/agent/ZCodeComposer.tsx
@@ -842,1 +842,2 @@ export function ZCodeComposer(props: ZCodeComposerProps): JSX.Element {
-  const canSend = composerText().trim().length > 0;
+  const canSend = canSubmitComposerPayload(composerText(), activeAttachments(), activeContextRefs().length);
+  const effectiveMode = props.permissionMode ?? "guarded";
`;

const SHOWCASE_RUNTIME_SNAPSHOT: EffectiveRuntimeSnapshot = {
  engine: "zeroclaw",
  protocol: "local",
  model: "claude-sonnet-4-5",
  cwd: "/Users/team/fdbase-workspace",
  allowedRoots: ["/Users/team/fdbase-workspace", "/Users/team/fdbase-docs"],
  sandboxBackend: "macos-seatbelt-v2",
  permissionMode: "guarded",
  planMode: false,
  appliedEnv: [
    { key: "FDBASE_SPACE_ID", valuePreview: "default", redacted: false, source: "workspace" },
    { key: "FDBASE_PG_PORT", valuePreview: "54321", redacted: false, source: "local_pg17" },
    { key: "RUST_LOG", valuePreview: "fdbase_edge=info", redacted: false, source: "profile" },
  ],
  blockedEnv: [
    { key: "AWS_SECRET_ACCESS_KEY", reason: "secret_policy_redacted" },
    { key: "ALL_PROXY", reason: "untrusted_proxy_blocked" },
  ],
  mcpServers: [
    {
      name: "MemoryHub 内置桥接",
      transport: "http",
      toolCount: 8,
      source: "builtin",
    },
    {
      name: "PG17 知识库索引",
      transport: "http",
      toolCount: 12,
      source: "space",
    },
  ],
  totalMcpTools: 20,
  ownMemoryMode: "fdbase_managed",
  memoryHub: {
    state: "active",
    bridged: true,
    degradedToNoop: false,
    spaceId: "default",
    endpointUrl: "http://127.0.0.1:8787/api/v1/mcp/memory",
    ownMemoryMode: "fdbase_managed",
    sharedRisk: false,
  },
  trustedProxyActive: false,
  configEpoch: 4,
  effectScopes: {
    httpProxy: "reconnect_required",
    ownMemoryMode: "next_turn",
    sandboxRoots: "immediate",
  },
};

const SHOWCASE_MCP_SERVER: McpServerSummary = {
  id: "mcp-pg17-kb",
  org_id: "org-fdbase",
  space_id: "default",
  name: "PG17 知识库与记忆网关",
  transport: "http",
  endpoint_url: "http://127.0.0.1:8787/api/v1/mcp/memory",
  command: null,
  args: [],
  has_headers_secret: true,
  enabled: true,
  allow_private: true,
  consecutive_failures: 0,
  circuit_open_until: null,
  last_error: null,
  last_healthy_at: "2026-04-02T10:25:00.000Z",
  discovered_tools: [
    {
      name: "memory_recall",
      description: "按空间语义向量与时间衰减召回相关长期记忆",
      input_schema: { type: "object", properties: { query: { type: "string" } } },
    },
    {
      name: "memory_propose",
      description: "提交待审批记忆提案并附带 fdb:// 溯源锚点",
      input_schema: { type: "object", properties: { content: { type: "string" } } },
    },
    {
      name: "kb_search_hybrid",
      description: "联合检索 PG17 文档树、多维表与合同摘要",
      input_schema: { type: "object", properties: { q: { type: "string" } } },
    },
  ],
  disabled_tools: ["memory_propose"],
  tool_stats: {
    memory_recall: {
      call_count: 142,
      error_count: 0,
      avg_latency_ms: 18,
      last_latency_ms: 16,
      last_called_at: "2026-04-02T10:24:00Z",
    },
    memory_propose: {
      call_count: 19,
      error_count: 0,
      avg_latency_ms: 34,
      last_latency_ms: 31,
      last_called_at: "2026-04-02T09:50:00Z",
    },
    kb_search_hybrid: {
      call_count: 86,
      error_count: 1,
      avg_latency_ms: 27,
      last_latency_ms: 24,
      last_called_at: "2026-04-02T10:20:00Z",
    },
  },
  created_at: "2026-03-15T08:00:00.000Z",
  updated_at: "2026-04-02T10:25:00.000Z",
};

const SHOWCASE_SERVERS: ServerProfile[] = [
  {
    id: "local",
    name: "本机便携实例",
    origin: "http://127.0.0.1:8787",
    isLocal: true,
    allowLocalCli: true,
    allowLocalLlm: true,
    allowComputeNode: true,
  },
  {
    id: "srv-prod",
    name: "研发集群 · 华东节点",
    origin: "https://fdbase.internal.cn",
    isLocal: false,
    allowLocalCli: true,
    allowLocalLlm: true,
    allowComputeNode: true,
  },
];

const nativeEventListeners = new Set<(ev: EdgeEventEnvelope) => void>();

function emitNativeBridgeEvent(ev: EdgeEventEnvelope): void {
  for (const listener of nativeEventListeners) {
    listener(ev);
  }
}

function installShowcaseNativeBridge(): void {
  setNativeBridgeForTest({
    onEvent: (listener) => {
      nativeEventListeners.add(listener);
      return () => {
        nativeEventListeners.delete(listener);
      };
    },
    appStateGet: async () => ({
      activeServerId: "local",
      extra: { ownMemoryMode: "fdbase_managed" },
    }),
    appStatePatch: async (patch) => patch,
    serversList: async () => SHOWCASE_SERVERS,
    desktopSnapshot: async () => ({
      ok: true,
      generatedAt: "2026-04-02T10:30:00.000Z",
      appVersion: "0.9.6",
      sidecarVersion: "0.9.6-edge",
      latencyMs: 4,
      compute: {
        enabled: true,
        bound: true,
        state: "idle",
        wsState: "connected",
        activeSlots: 1,
        maxSlots: 4,
      },
      localModels: { engines: 2, healthyEngines: 2, modelsCount: 6, discoveredAt: "2026-04-02T10:00:00Z" },
      watchFolders: { total: 2, enabled: 2, syncedCount: 48, conflictCount: 0, lastSyncedAt: "2026-04-02T10:20:00Z" },
      audioCapture: { spooledCount: 1, spooledBytes: 2_457_600 },
      assetCache: { entryCount: 36, totalBytes: 18_874_368, maxBytes: 536_870_912 },
      dropIngest: { activeJobs: 0, queuedFiles: 0, completedFiles: 14, failedFiles: 0 },
    }),
    diagnosticsPreferences: async () => ({
      installId: "inst-fdbase-mac-01",
      crashReportingEnabled: false,
      telemetryEnabled: false,
      offlineMode: true,
      ingestUrl: "",
      lastTelemetrySentAt: null,
    }),
    harnessRegistry: async () => [
      { id: "zeroclaw", name: "ZeroClaw", tier: "L1", command: "zeroclaw", available: true, version: "1.4.2" },
      { id: "claude", name: "Claude Code", tier: "L1", command: "claude", available: true, version: "2.1.14" },
      { id: "codex", name: "Codex CLI", tier: "L1", command: "codex", available: true, version: "1.6.0" },
    ],
    harnessDiagnostics: async () => ({
      updatedAt: "2026-04-02T10:28:00.000Z",
      diagnostics: [
        {
          id: "zeroclaw",
          displayName: "FDBase 内置 ZeroClaw",
          binary: "zeroclaw",
          protocol: "local",
          available: true,
          resolvedPath: "/Applications/FDBase.app/Contents/MacOS/zeroclaw",
          version: "1.4.2",
          parsedSemver: "1.4.2",
          minSupportedVersion: "1.2.0",
          isOutdated: false,
          healthStatus: "ready",
          authReady: true,
          authKind: "builtin",
          byokOnlyCompliance: true,
          oauthDetectedButBlocked: false,
          diagnosticSummary: "进程内直连模式已就绪，PG17 MemoryHub 托管生效。",
          installCmd: "",
          upgradeCmd: "",
          byokEnvHint: null,
        },
        {
          id: "claude",
          displayName: "Claude Code",
          binary: "claude",
          protocol: "acp",
          available: true,
          resolvedPath: "/usr/local/bin/claude",
          version: "2.1.14",
          parsedSemver: "2.1.14",
          minSupportedVersion: "2.0.0",
          isOutdated: false,
          healthStatus: "ready",
          authReady: true,
          authKind: "byok_api_key",
          byokOnlyCompliance: true,
          oauthDetectedButBlocked: false,
          diagnosticSummary: "BYOK API Key 已校验，满足企业隔离合规要求。",
          installCmd: "npm i -g @anthropic-ai/claude-code",
          upgradeCmd: "npm i -g @anthropic-ai/claude-code@latest",
          byokEnvHint: "ANTHROPIC_API_KEY",
        },
        {
          id: "codex",
          displayName: "Codex CLI",
          binary: "codex",
          protocol: "acp",
          available: true,
          resolvedPath: "/usr/local/bin/codex",
          version: "1.6.0",
          parsedSemver: "1.6.0",
          minSupportedVersion: "1.5.0",
          isOutdated: false,
          healthStatus: "ready",
          authReady: true,
          authKind: "byok_api_key",
          byokOnlyCompliance: true,
          oauthDetectedButBlocked: false,
          diagnosticSummary: "ACP 通道与沙箱策略已对齐，支持 Worktree 隔离执行。",
          installCmd: "npm i -g @openai/codex",
          upgradeCmd: "npm i -g @openai/codex@latest",
          byokEnvHint: "OPENAI_API_KEY",
        },
      ],
      ownMemoryDescriptors: [
        {
          harnessId: "claude",
          switch: "in_own_folder",
          sharedRisk: true,
          riskNote: "外部 CLI 默认写入 ~/.claude/projects；开启托管模式可隔离个人记忆并路由至 MemoryHub。",
        },
      ],
    }),
    harnessInspectEffectiveRuntime: async () => SHOWCASE_RUNTIME_SNAPSHOT,
    networkProxyGet: async () => ({
      config: {
        enabled: false,
        httpProxy: "",
        httpsProxy: "",
        noProxy: "127.0.0.1,localhost",
        customCaPath: "",
        updatedAt: "2026-04-02T10:20:00.000Z",
      },
      configEpoch: 4,
      effectScope: "reconnect_required",
    }),
    runStart: async () => ({ runId: "run-showcase-1" }),
    runSteer: async () => undefined,
    runCancel: async () => undefined,
    runRespondPermission: async () => undefined,
    gitCheckpointCreate: async (repoRoot, opts) => ({
      checkpointId: "ckpt-turn-01",
      repoRoot,
      headSha: "bc7088d",
      label: opts?.label ?? "turn-01",
      createdAt: "2026-04-02T10:25:00.000Z",
      files: [
        { path: "server/crates/fdbase-mod-chat/src/service.rs", existed: true, sizeBytes: 12480 },
        { path: "apps/NSH/src/views/agent/ZCodeComposer.tsx", existed: true, sizeBytes: 64200 },
      ],
    }),
    gitStatus: async (repoRoot) => ({
      isGitRepo: true,
      repoRoot,
      branch: "main",
      headSha: "bc7088d",
      ahead: 2,
      behind: 0,
      dirty: true,
      staged: [{ path: "server/crates/fdbase-mod-chat/src/service.rs", status: "M" }],
      unstaged: [
        { path: "apps/NSH/src/views/agent/ZCodeComposer.tsx", status: "M" },
        { path: "apps/NSH/src/lib/shortcuts.ts", status: "M" },
      ],
      untracked: [],
    }),
    gitDiff: async (repoRoot) => ({
      repoRoot,
      patch: SHOWCASE_DIFF_PATCH,
      stats: { filesChanged: 2, added: 6, deleted: 1 },
      truncated: false,
    }),
    gitStage: async (repoRoot, paths) => ({
      ok: true,
      repoRoot,
      affectedPaths: paths ?? [],
      all: !paths,
    }),
    gitUnstage: async (repoRoot, paths) => ({
      ok: true,
      repoRoot,
      affectedPaths: paths ?? [],
      all: !paths,
    }),
    gitDiscard: async (repoRoot, opts) => ({
      ok: true,
      repoRoot,
      affectedPaths: opts?.paths ?? [],
      all: !opts?.paths,
    }),
    gitCommit: async (repoRoot, message) => ({
      repoRoot,
      sha: "8f31d2c9a10b",
      shortSha: "8f31d2c",
      message,
    }),
    worktreeList: async (repoRoot) => [
      {
        threadId: "feat-plan-mode",
        repoRoot,
        worktreePath: `${repoRoot}/.worktrees/feat-plan-mode`,
        branch: "agent/feat-plan-mode",
        dirty: true,
      },
      {
        threadId: "fix-sse-coalescer",
        repoRoot,
        worktreePath: `${repoRoot}/.worktrees/fix-sse-coalescer`,
        branch: "agent/fix-sse-coalescer",
        dirty: false,
      },
    ],
    worktreeAudit: async (repoRoot) => ({
      repoRoot,
      entries: [
        {
          threadId: "feat-plan-mode",
          worktreePath: `${repoRoot}/.worktrees/feat-plan-mode`,
          status: "ok",
          diskBytes: 18_432_000,
          locked: false,
          isMain: false,
        },
        {
          threadId: "orphan-legacy-01",
          worktreePath: `${repoRoot}/.worktrees/orphan-legacy-01`,
          status: "orphan_leftover",
          diskBytes: 42_991_616,
          locked: false,
          isMain: false,
        },
      ],
      totalDiskBytes: 61_423_616,
      managedDiskBytes: 61_423_616,
      orphanCount: 1,
      prunableCount: 1,
    }),
    worktreeCleanupOrphans: async () => ({
      removedThreadIds: ["orphan-legacy-01"],
      skippedOccupiedIds: [],
      pruned: true,
      freedBytes: 42_991_616,
    }),
    fallbackStatus: async () => [
      {
        id: "fb-claude",
        name: "Anthropic 主线路",
        label: "Anthropic 主线路",
        provider: "anthropic",
        engine: "claude",
        model: "claude-sonnet-4-5",
        priority: 1,
        enabled: true,
        healthy: true,
        isAvailable: true,
        healthState: "healthy",
      },
      {
        id: "fb-deepseek",
        name: "DeepSeek 备选线路",
        label: "DeepSeek 备选线路",
        provider: "deepseek",
        engine: "deepseek",
        model: "deepseek-reasoner",
        priority: 2,
        enabled: true,
        healthy: false,
        isAvailable: false,
        healthState: "quota_cooldown",
        cooldownRemainingSecs: 38,
      },
    ],
    usageLimits: async () => [
      {
        provider: "claude",
        usedTokens: 64_200,
        limitTokens: 200_000,
        windowLabel: "5h 配额窗口",
        utilizationPct: 32,
      },
      {
        provider: "codex",
        usedTokens: 18_500,
        limitTokens: 100_000,
        windowLabel: "24h 配额窗口",
        utilizationPct: 19,
      },
    ],
    trustList: async () => [
      { path: "/Users/team/fdbase-workspace", level: "standard", label: "FDBase 核心仓库" },
    ],
    updaterStatus: async () => ({
      phase: "available",
      currentVersion: "0.9.5",
      latestVersion: "0.9.6",
      updateAvailable: true,
      channel: "stable",
      notesMd: "修复多工作树孤儿回收并优化 PG17 全文索引吞吐。",
      publishedAt: "2026-04-02T08:00:00.000Z",
      artifactUrl: "https://releases.fdbase.dev/nsh/0.9.6/FDBase-0.9.6-arm64.dmg",
      expectedSha256: "9b41e7f2a803c5d112ab9042e7788a64f0c11b32d488f512",
      downloadedPath: null,
      verifiedSha256: null,
      lastCheckedAt: "2026-04-02T10:15:00.000Z",
      error: null,
    }),
    shimList: async () => [
      {
        session_id: "shim-local-01",
        pid: 42810,
        socket_path: "/tmp/fdbase-shim-01.sock",
        spool_path: null,
        state: "awaiting_hitl",
        exit_code: null,
        latest_seq: 18,
        last_acked_seq: 17,
        pending_hitl_count: 1,
      },
    ],
    audioListDevices: async () => [
      { id: "mic-mbp", name: "MacBook Pro 阵列麦克风", kind: "mic", isDefault: true },
    ],
    audioStatus: async () => ({
      recording: false,
      mode: "system_and_mic",
      consentMode: "explicit_banner",
      enableCrossMeetingVoiceprint: false,
      durationSec: 428,
      spoolPendingCount: 1,
    }),
    audioSpoolList: async () => [
      {
        id: "spool-q2-sync",
        title: "Q2 发布前架构对齐例会",
        createdAt: "2026-04-02T09:30:00.000Z",
        sizeBytes: 2_457_600,
        status: "pending",
        serverId: "local",
      },
    ],
    speechDictationStatus: async () => ({
      available: true,
      active: false,
      generation: 0,
      backend: "macos_speech_helper",
      locale: "zh-Hans",
      transcript: "",
      helperPath: null,
    }),
    voiceDictationStatus: async () => ({
      available: true,
      engineId: "whisper-cli",
      models: ["base"],
      readyForDispatch: true,
    }),
    localServerStatus: async () => ({
      phase: "running",
      url: "http://127.0.0.1:8787",
      dataDir: "/Users/team/.fdbase/local",
      pgBinDir: "/Applications/FDBase.app/Contents/Resources/pg17/bin",
      bundledAvailable: true,
      error: null,
    }),
  });
}

function RuntimeWorktreeShowcaseScene(): JSX.Element {
  const store = createAgentWorkbenchStore();
  store.repoRoot.set("/Users/team/fdbase-workspace");
  store.effectiveRuntime.set(SHOWCASE_RUNTIME_SNAPSHOT);
  store.staleConfigEpoch.set(5);
  void Promise.all([
    store.loadWorktrees(),
    store.auditWorktrees(),
    store.loadLimitsAndFallback(),
  ]);

  return (
    <View
      testID="showcase-runtime-worktree-scene"
      class="flex-1 bg-background flex-col min-w-0 min-h-0"
    >
      <View class="h-[48px] px-5 border-b border-border flex-row items-center justify-between gap-3 shrink-0">
        <View class="flex-row items-center gap-2">
          <ToneIcon name="shield" size={15} class="tint-ink-secondary" />
          <Text class="text-base font-semibold text-foreground">
            ContextDock · 运行时有效配置快照与 Git Worktree 审计
          </Text>
        </View>
        <Text class="text-sm font-mono text-ink-tertiary">
          /Users/team/fdbase-workspace · main
        </Text>
      </View>

      <View class="flex-1 flex-row min-h-0">
        <View class="flex-1 min-w-0 border-r border-border flex-col">
          <EffectiveRuntimePane
            snapshot={store.effectiveRuntime()}
            loading={store.loadingRuntime()}
            configStaleEpoch={store.staleConfigEpoch()}
            onRefresh={() => void store.inspectEffectiveRuntime()}
            onReconnect={() => store.staleConfigEpoch.set(null)}
          />
        </View>
        <View class="flex-1 min-w-0 flex-col">
          <WorktreeInspectorPane store={store} />
        </View>
      </View>
    </View>
  );
}

function HarnessMcpShowcaseScene(): JSX.Element {
  const mcpServer = signal<McpServerSummary>(SHOWCASE_MCP_SERVER);

  return (
    <View
      testID="showcase-harness-mcp-scene"
      class="flex-1 bg-background flex-col min-w-0 min-h-0"
    >
      <View class="h-[48px] px-5 border-b border-border flex-row items-center justify-between gap-3 shrink-0">
        <View class="flex-row items-center gap-2">
          <ToneIcon name="cpu" size={15} class="tint-ink-secondary" />
          <Text class="text-base font-semibold text-foreground">
            本机 Edge 引擎治理 · MCP 工具体检 · 增量更新与加密备份
          </Text>
        </View>
        <Text class="text-sm text-ink-tertiary">
          ZeroClaw 置顶 · BYOK 合规 · AES-256-GCM
        </Text>
      </View>

      <View class="flex-1 flex-row min-h-0">
        <Scroll class="flex-1 min-w-0 border-r border-border" contentClass="p-5 gap-5">
          <HarnessSettingsPane readOnly={false} />
        </Scroll>
        <Scroll class="flex-1 min-w-0" contentClass="p-5 gap-5">
          <McpInspectorSection
            server={mcpServer()}
            spaceId="default"
            onEdit={() => undefined}
            onServerUpdated={(next) => mcpServer.set(next)}
            onDeleted={() => undefined}
          />
          <UpdaterSection />
          <BackupAndSyncSection />
        </Scroll>
      </View>
    </View>
  );
}

function MeetingsApprovalsShowcaseScene(): JSX.Element {
  return (
    <View
      testID="showcase-meetings-approvals-scene"
      class="flex-1 bg-background flex-col min-w-0 min-h-0"
    >
      <View class="h-[360px] shrink-0 flex-col overflow-hidden">
        <ApprovalsView />
      </View>
      <View class="h-[1px] w-full bg-border shrink-0" />
      <View class="flex-1 min-h-0 flex-col overflow-hidden">
        <MeetingsView />
      </View>
    </View>
  );
}

interface RailEntry {
  id: FullShowcaseScene;
  icon: ToneIconName;
  label: string;
}

const RAIL_ENTRIES: readonly RailEntry[] = [
  { id: "agent", icon: "sparkles", label: "工作台" },
  { id: "runtime_worktree", icon: "shield", label: "运行时" },
  { id: "bots", icon: "users", label: "AI 同事" },
  { id: "settings_providers", icon: "settings", label: "设置" },
  { id: "settings_harness_mcp", icon: "cpu", label: "引擎" },
  { id: "home", icon: "home", label: "首页" },
  { id: "meetings_approvals", icon: "check-square", label: "审批纪要" },
];

function FullAppShowcaseHarness(): JSX.Element {
  installShowcaseNativeBridge();
  servers.set(SHOWCASE_SERVERS);
  activeServerId.set("local");
  inspectorOpen.set(true);
  void Storage.setItem(PINNED_THREADS_STORAGE_KEY, JSON.stringify(["conv-zcode"])).catch(() => {
    /* ignore storage error in headless runner */
  });

  const activeScene = signal<FullShowcaseScene>("agent");

  effect(() => {
    void Storage.getItem("fullapp.showcase.scene")
      .then((val) => {
        if (
          val === "agent" ||
          val === "runtime_worktree" ||
          val === "bots" ||
          val === "settings_providers" ||
          val === "settings_harness_mcp" ||
          val === "home" ||
          val === "meetings_approvals"
        ) {
          activeScene.set(val);
        }
      })
      .catch(() => {
        /* ignore storage read error */
      });
  });

  const emitRichAgentTurn = () => {
    const now = Date.now();
    dispatchEdgeEvent({
      seq: 301,
      event_type: "local_run_event",
      ts_ms: now,
      payload: {
        runId: "run-showcase-1",
        conversationId: "conv-zcode",
        type: "thinking_delta",
        delta: "1. 核对 Plan 模式只读工具过滤边界\n2. 校验 ZCodeComposer 附件提交门禁与快捷键清理",
        elapsed_ms: 2400,
      },
    });
    dispatchEdgeEvent({
      seq: 302,
      event_type: "local_run_event",
      ts_ms: now + 40,
      payload: {
        runId: "run-showcase-1",
        conversationId: "conv-zcode",
        type: "tool_call",
        toolCallId: "tc-read-1",
        toolName: "workspace.read_file",
        summary: "读取 service.rs 工具过滤逻辑",
        args: { path: "server/crates/fdbase-mod-chat/src/service.rs" },
      },
    });
    dispatchEdgeEvent({
      seq: 303,
      event_type: "local_run_event",
      ts_ms: now + 110,
      payload: {
        runId: "run-showcase-1",
        conversationId: "conv-zcode",
        type: "tool_result",
        toolCallId: "tc-read-1",
        toolName: "workspace.read_file",
        output: { lines: 248 },
        duration_ms: 70,
        isError: false,
      },
    });
    dispatchEdgeEvent({
      seq: 304,
      event_type: "local_run_event",
      ts_ms: now + 130,
      payload: {
        runId: "run-showcase-1",
        conversationId: "conv-zcode",
        type: "tool_call",
        toolCallId: "tc-edit-2",
        toolName: "workspace.write_file",
        summary: "更新 Plan 模式只读工具裁剪",
        args: { path: "server/crates/fdbase-mod-chat/src/service.rs" },
      },
    });
    dispatchEdgeEvent({
      seq: 305,
      event_type: "local_run_event",
      ts_ms: now + 220,
      payload: {
        runId: "run-showcase-1",
        conversationId: "conv-zcode",
        type: "tool_result",
        toolCallId: "tc-edit-2",
        toolName: "workspace.write_file",
        output: { updated: true },
        duration_ms: 90,
        isError: false,
      },
    });
    dispatchEdgeEvent({
      seq: 306,
      event_type: "local_run_event",
      ts_ms: now + 240,
      payload: {
        runId: "run-showcase-1",
        conversationId: "conv-zcode",
        type: "tool_call",
        toolCallId: "tc-exec-3",
        toolName: "shell.exec",
        summary: "运行 fdbase-mod-chat 单元测试",
        args: { cmd: "cargo test -p fdbase-mod-chat --lib" },
      },
    });
    dispatchEdgeEvent({
      seq: 307,
      event_type: "local_run_event",
      ts_ms: now + 420,
      payload: {
        runId: "run-showcase-1",
        conversationId: "conv-zcode",
        type: "tool_result",
        toolCallId: "tc-exec-3",
        toolName: "shell.exec",
        output: { passed: 35, failed: 0 },
        duration_ms: 180,
        isError: false,
      },
    });
    dispatchEdgeEvent({
      seq: 308,
      event_type: "local_run_event",
      ts_ms: now + 440,
      payload: {
        runId: "run-showcase-1",
        conversationId: "conv-zcode",
        type: "delta",
        text: [
          "已完成 PG17 对话管线的只读裁剪与前端单盒发送器对齐，核心校验逻辑如下：",
          "",
          "```rust",
          "pub fn resolve_plan_mode_tools(tools: Vec<ToolSpec>) -> Vec<ToolSpec> {",
          "    tools.into_iter().filter(|t| t.read_only).collect()",
          "}",
          "```",
          "",
          "相关变更已记录到检查点，可在右侧差异面板按文件暂存或提交。",
        ].join("\n"),
      },
    });
    dispatchEdgeEvent({
      seq: 309,
      event_type: "local_run_event",
      ts_ms: now + 460,
      payload: {
        runId: "run-showcase-1",
        conversationId: "conv-zcode",
        type: "done",
      },
    });
    dispatchEdgeEvent({
      seq: 310,
      event_type: "local_run_event",
      ts_ms: now + 480,
      payload: {
        runId: "run-showcase-1",
        conversationId: "conv-zcode",
        type: "permission_request",
        requestId: "req-hitl-cargo",
        toolName: "shell.exec",
        title: "允许执行全量工作区集成测试",
        payloadPreview: "cargo test --manifest-path server/Cargo.toml --workspace --lib",
        riskLevel: "medium",
      },
    });
  };

  const emitRecoveryAndAskUser = () => {
    const now = Date.now();
    dispatchEdgeEvent({
      seq: 401,
      event_type: "local_run_event",
      ts_ms: now,
      payload: {
        runId: "run-recovery-1",
        conversationId: "conv-zcode",
        type: "delta",
        text: "正在分析 PG17 索引执行计划与慢查询分布（已保留上半段结构化结论）……",
      },
    });
    dispatchEdgeEvent({
      seq: 402,
      event_type: "local_run_event",
      ts_ms: now + 20,
      payload: {
        runId: "run-recovery-1",
        conversationId: "conv-zcode",
        type: "error",
        message: "HTTP 429 rate_limit_exceeded: 当前通道触发限流，已保留已生成正文。",
        retry_after_secs: 15,
      },
    });
    dispatchEdgeEvent({
      seq: 403,
      event_type: "local_run_event",
      ts_ms: now + 40,
      payload: {
        runId: "run-recovery-1",
        conversationId: "conv-zcode",
        type: "ask_user_question",
        requestId: "ask-pg17-migration",
        title: "发布前确认数据库索引与工作树策略",
        questions: [
          {
            id: "q-index",
            prompt: "是否本次同步重建 FTS5 全文检索索引？",
            options: [
              { id: "opt-bg", label: "后台异步重建", description: "不阻塞当前读写，约 12 秒完成" },
              { id: "opt-skip", label: "暂保持现有索引", description: "留待夜间巡检窗口执行" },
            ],
          },
          {
            id: "q-worktree",
            prompt: "是否自动回收过期孤儿 Worktree（释放 41 MB）？",
            options: [
              { id: "opt-clean", label: "立即安全回收", description: "跳过占用中的分支目录" },
              { id: "opt-keep", label: "保留供人工复核", description: "仅在侧栏保留审计标记" },
            ],
          },
        ],
      },
    });
  };

  const emitMeetingTranscript = () => {
    const now = Date.now();
    const lines = [
      {
        id: "seg-1",
        idx: 0,
        startMs: 0,
        endMs: 14000,
        speaker: "林然",
        text: "本次发布评审确认三件事：第一，PG17 单真源已经通过 153 项服务端单测，OpenAPI 契约同步完成。",
      },
      {
        id: "seg-2",
        idx: 1,
        startMs: 15000,
        endMs: 32000,
        speaker: "周明远",
        text: "第二，NSH 桌面端 446 项无头测试全绿，请陈晨今天下班前完成 macOS 视觉走查截图归档。",
      },
      {
        id: "seg-3",
        idx: 2,
        startMs: 33000,
        endMs: 49000,
        speaker: "陈晨",
        text: "第三，离线会议纪要严格锁定禁止跨会议声纹采集，所有待办行动项一键写入空间多维表。",
      },
    ];
    for (const seg of lines) {
      const ev: EdgeEventEnvelope = {
        seq: 500 + seg.idx,
        event_type: "audio.transcript_segment",
        ts_ms: now + seg.idx * 10,
        payload: {
          segmentId: seg.id,
          index: seg.idx,
          startMs: seg.startMs,
          endMs: seg.endMs,
          channel: "dual_lr",
          speakerLabel: seg.speaker,
          text: seg.text,
          confidence: 0.97,
        },
      };
      emitNativeBridgeEvent(ev);
      dispatchEdgeEvent(ev);
    }
  };

  const switchScene = (scene: FullShowcaseScene) => {
    activeScene.set(scene);
    if (scene === "agent") {
      navigate("agent");
    } else if (scene === "bots") {
      navigate("bots");
    } else if (scene === "settings_providers") {
      navigate("settings", { settingsSection: "providers" });
    } else if (scene === "home") {
      navigate("home");
    } else if (scene === "meetings_approvals") {
      navigate("approvals");
    }
  };

  return (
    <View testID="fullapp-showcase-root" class="flex-1 flex-row bg-background min-w-0 min-h-0">
      {/* Compact 52px Scene Navigation Rail */}
      <View class="w-[52px] shrink-0 bg-sidebar border-r border-border flex-col items-center justify-between py-2.5">
        <View class="flex-col items-center gap-1">
          <Each of={[...RAIL_ENTRIES]} key={(item) => item.id}>
            {(item) => {
              const isSelected = () => activeScene() === item().id;
              return (
                <Button
                  testID={`showcase-nav-${item().id}`}
                  selected={isSelected()}
                  accessibilityLabel={item().label}
                  tooltip={<ToneTooltip label={item().label} placement="right" />}
                  style={resolveMotionStyle(MOTION.press)}
                  onPress={() => switchScene(item().id)}
                  class={`w-9 h-9 rounded-[10px] items-center justify-center active:scale-[0.95] ${
                    isSelected() ? "bg-tint-strong" : "bg-transparent hover:bg-tint-field"
                  }`}
                >
                  <ToneIcon
                    name={item().icon}
                    size={16}
                    class={isSelected() ? "tint-foreground" : "tint-ink-secondary"}
                  />
                </Button>
              );
            }}
          </Each>
        </View>

        <View class="flex-col items-center gap-1.5">
          <Button
            testID="showcase-theme-toggle"
            accessibilityLabel="切换明暗主题"
            tooltip={<ToneTooltip label="切换明暗主题" placement="right" />}
            style={resolveMotionStyle(MOTION.press)}
            onPress={() => setColorScheme(colorScheme() === "dark" ? "light" : "dark")}
            class="w-8 h-8 rounded-full border border-border items-center justify-center hover:bg-tint-field"
          >
            <ToneIcon
              name={colorScheme() === "dark" ? "sun" : "moon"}
              size={14}
              class="tint-ink-secondary"
            />
          </Button>
          <Button
            testID="showcase-emit-agent-turn"
            accessibilityLabel="注入多步工具回合"
            style={resolveMotionStyle(MOTION.press)}
            onPress={emitRichAgentTurn}
            class="w-7 h-7 rounded-full items-center justify-center hover:bg-tint-field"
          >
            <ToneIcon name="terminal" size={12} class="tint-ink-tertiary" />
          </Button>
          <Button
            testID="showcase-emit-recovery"
            accessibilityLabel="注入限流恢复与提问卡"
            style={resolveMotionStyle(MOTION.press)}
            onPress={emitRecoveryAndAskUser}
            class="w-7 h-7 rounded-full items-center justify-center hover:bg-tint-field"
          >
            <ToneIcon name="alert-circle" size={12} class="tint-ink-tertiary" />
          </Button>
          <Button
            testID="showcase-emit-meeting"
            accessibilityLabel="注入离线会议听写分段"
            style={resolveMotionStyle(MOTION.press)}
            onPress={emitMeetingTranscript}
            class="w-7 h-7 rounded-full items-center justify-center hover:bg-tint-field"
          >
            <ToneIcon name="mic" size={12} class="tint-ink-tertiary" />
          </Button>
          <Button
            testID="showcase-toggle-inspector"
            accessibilityLabel="切换右侧检查器"
            style={resolveMotionStyle(MOTION.press)}
            onPress={() => inspectorOpen.update((v) => !v)}
            class="w-7 h-7 rounded-full items-center justify-center hover:bg-tint-field"
          >
            <ToneIcon name="panel-right" size={12} class="tint-ink-tertiary" />
          </Button>
        </View>
      </View>

      {/* Active Scene Stage */}
      <View class="flex-1 min-w-0 min-h-0 flex-col relative">
        <If when={activeScene() === "agent"}>
          <AgentWorkbenchView />
        </If>
        <If when={activeScene() === "runtime_worktree"}>
          <RuntimeWorktreeShowcaseScene />
        </If>
        <If when={activeScene() === "bots"}>
          <BotsView />
        </If>
        <If when={activeScene() === "settings_providers"}>
          <SettingsView />
        </If>
        <If when={activeScene() === "settings_harness_mcp"}>
          <HarnessMcpShowcaseScene />
        </If>
        <If when={activeScene() === "home"}>
          <HomeView />
        </If>
        <If when={activeScene() === "meetings_approvals"}>
          <MeetingsApprovalsShowcaseScene />
        </If>

        <ToneToastHost />
      </View>
    </View>
  );
}

mount(FullAppShowcaseHarness);
