/**
 * AgentTestHarness — Headless `nsh test` mount entry for `AgentWorkbenchView` & `SettingsView`
 * using `setNativeBridgeForTest()` so UI tests run deterministically without live PG17/PTY/Keychain.
 */
import { keymap, mount, signal, Storage, Text, View } from "nsh";
import { ResizablePanel, ResizablePanelGroup } from "nsh/base";
import { setNativeBridgeForTest } from "../../lib/native";
import { dispatchEdgeEvent, inspectorOpen, navigate } from "../../lib/store";
import { effectiveSidePaneVisible, renderSidePaneResizeHandle, resetSidePaneForTest, SIDE_PANE_MAX_WIDTH, SIDE_PANE_MIN_WIDTH, SidePaneHost, sidePaneWidth, toggleSidePane } from "../../shell/sidepane";
import { ToneButton, ToneToastHost } from "../../ui";
import { AgentWorkbenchView } from "../AgentWorkbenchView";
import { SettingsView } from "../SettingsView";
import { PREFERRED_ENGINE_STORAGE_KEY } from "./agentState";

const SAMPLE_PATCH = `diff --git a/中文说明.md b/中文说明.md
index 1111111..2222222 100644
--- a/中文说明.md
+++ b/中文说明.md
@@ -1,2 +1,3 @@
 # FDBase
-旧版说明
+新版原生客户端说明
+// verified via gitDiff
`;

function AgentTestHarness() {
  const activeTab = signal<"agent" | "settings">("agent");
  const lastEventLog = signal<string>("ready");
  const voiceAvailable = signal<boolean>(false);
  const activeKeyBinds = signal<number>(0);

  // Track active keymap.bind() registrations to prove zero listener leaks in tests
  const km = keymap as unknown as { bind: (...args: unknown[]) => unknown };
  const origBind = km.bind.bind(keymap);
  let bindCount = 0;
  try {
    km.bind = (...args: unknown[]) => {
      const unbind = origBind(...args);
      bindCount += 1;
      queueMicrotask(() => activeKeyBinds.set(bindCount));
      let released = false;
      return () => {
        if (!released) {
          released = true;
          bindCount = Math.max(0, bindCount - 1);
          queueMicrotask(() => activeKeyBinds.set(bindCount));
        }
        if (typeof unbind === "function") {
          (unbind as () => void)();
        }
      };
    };
  } catch {
    // fallback if keymap object is frozen
  }

  // Ensure inspector and persisted engine preference start clean at harness mount
  resetSidePaneForTest();
  navigate("agent");
  inspectorOpen.set(false);
  void Storage.setItem(PREFERRED_ENGINE_STORAGE_KEY, "").catch(() => undefined);

  setNativeBridgeForTest({
    onEvent: () => () => {},
    appStateGet: async () => ({}),
    appStatePatch: async (patch) => patch,
    serversList: async () => [],
    desktopSnapshot: async () => ({
      ok: true,
      generatedAt: "2026-01-01T00:00:00Z",
      appVersion: "0.9.5-test",
      sidecarVersion: "0.9.5-edge",
      latencyMs: 3,
      compute: {
        enabled: false,
        bound: false,
        state: "idle",
        wsState: "disconnected",
        activeSlots: 0,
        maxSlots: 4,
      },
      localModels: { engines: 1, healthyEngines: 1, modelsCount: 2, discoveredAt: null },
      watchFolders: { total: 0, enabled: 0, syncedCount: 0, conflictCount: 0, lastSyncedAt: null },
      audioCapture: { spooledCount: 0, spooledBytes: 0 },
      assetCache: { entryCount: 0, totalBytes: 0, maxBytes: 1024 },
      dropIngest: { activeJobs: 0, queuedFiles: 0, completedFiles: 0, failedFiles: 0 },
    }),
    diagnosticsPreferences: async () => ({
      installId: "inst-test",
      crashReportingEnabled: false,
      telemetryEnabled: false,
      offlineMode: true,
      ingestUrl: "",
      lastTelemetrySentAt: null,
    }),
    harnessRegistry: async () => [
      { id: "claude", name: "Claude Code", tier: "L1", command: "claude", available: true, version: "2.1.0" },
      { id: "codex", name: "Codex CLI", tier: "L1", command: "codex", available: true, version: "1.4.0" },
    ],
    runStart: async (req) => {
      lastEventLog.set(`runStart:${req.agentId ?? req.engine ?? ""}:srv=${req.serverId ?? ""}:wt=${req.threadId ?? ""}`);
      return { runId: "run-mock-1" };
    },
    runSteer: async (runId, prompt) => {
      lastEventLog.set(`runSteer:${runId}:${prompt}`);
    },
    runCancel: async (runId) => {
      lastEventLog.set(`runCancel:${runId}`);
    },
    runRespondPermission: async (req) => {
      lastEventLog.set(`perm:${req.requestId}:${req.decision}`);
    },
    voiceDictationStatus: async () => ({
      available: voiceAvailable(),
      engineId: "whisper-cli",
      models: voiceAvailable() ? ["base"] : [],
      readyForDispatch: voiceAvailable(),
    }),
    speechDictationStatus: async () => ({
      available: voiceAvailable(),
      active: false,
      generation: 0,
      backend: "macos_speech_helper",
      locale: "zh-Hans",
      transcript: "",
      helperPath: null,
    }),
    speechDictationStart: async () => {
      lastEventLog.set("speechStart:ok");
      return {
        available: true,
        active: true,
        generation: 1,
        backend: "macos_speech_helper",
        locale: "zh-Hans",
        transcript: "",
        helperPath: null,
      };
    },
    speechDictationStop: async () => {
      lastEventLog.set("speechStop:ok");
      return {
        available: true,
        active: false,
        generation: 1,
        backend: "macos_speech_helper",
        locale: "zh-Hans",
        transcript: "",
        helperPath: null,
      };
    },
    speechDictationCancel: async () => {
      lastEventLog.set("speechCancel:ok");
      return {
        available: true,
        active: false,
        generation: 2,
        backend: "macos_speech_helper",
        locale: "zh-Hans",
        transcript: "",
        helperPath: null,
      };
    },
    voiceDictationDispatch: async (req) => {
      lastEventLog.set(`voiceDispatch:${req.transcript}`);
      return {
        accepted: true,
        engine: req.engine ?? "claude",
        cwd: req.cwd,
        prompt: req.transcript,
        threadId: req.threadId ?? null,
      };
    },
    gitStatus: async (repoRoot) => ({
      isGitRepo: true,
      repoRoot,
      branch: "main",
      headSha: "abc1234",
      ahead: 0,
      behind: 0,
      dirty: true,
      staged: [],
      unstaged: [{ path: "中文说明.md", status: "M" }],
      untracked: [],
    }),
    gitDiff: async (_repoRoot, opts) => {
      lastEventLog.set(`gitDiff:${opts?.path ?? "all"}`);
      return {
        repoRoot: _repoRoot,
        patch: SAMPLE_PATCH,
        stats: { filesChanged: 1, added: 2, deleted: 1 },
        truncated: false,
      };
    },
    worktreeList: async (repoRoot) => [
      {
        threadId: "feat-ui",
        repoRoot,
        worktreePath: `${repoRoot}/.worktrees/feat-ui`,
        branch: "agent/feat-ui",
        dirty: true,
      },
    ],
    worktreeCreate: async (req) => {
      lastEventLog.set(`worktreeCreate:${req.threadId}:${req.baseRef ?? ""}`);
      return {
        threadId: req.threadId,
        repoRoot: req.repoRoot,
        worktreePath: `${req.repoRoot}/.worktrees/${req.threadId}`,
        branch: `agent/${req.threadId}`,
        baseRef: req.baseRef ?? null,
        dirty: false,
      };
    },
    worktreeDiff: async () => ({
      patch: SAMPLE_PATCH,
      stats: { filesChanged: 1, added: 2, deleted: 1 },
    }),
    worktreeCleanup: async (req) => {
      lastEventLog.set(`worktreeCleanup:${req.threadId}`);
    },
    fallbackStatus: async () => [
      {
        id: "fb-1",
        name: "Primary Neon",
        label: "Primary Neon",
        provider: "gemini",
        engine: "gemini",
        model: "neon",
        priority: 1,
        enabled: true,
        healthy: true,
        isAvailable: true,
        healthState: "healthy",
      },
      {
        id: "fb-2",
        name: "Backup Claude",
        label: "Backup Claude",
        provider: "claude",
        engine: "claude",
        model: "sonnet",
        priority: 2,
        enabled: true,
        healthy: false,
        isAvailable: false,
        healthState: "quota_cooldown",
        cooldownRemainingSecs: 45,
      },
    ],
    usageLimits: async () => [
      {
        provider: "claude",
        usedTokens: 42000,
        limitTokens: 100000,
        windowLabel: "5h 窗口",
        utilizationPct: 42,
      },
      {
        provider: "codex",
        usedTokens: 12000,
        limitTokens: null,
        windowLabel: "24h",
      },
    ],
    ptySpawn: async (cfg) => {
      lastEventLog.set(`ptySpawn:${cfg.cwd}`);
      return { sessionId: "pty-mock-1" };
    },
    ptyWrite: async (_sid, data) => {
      lastEventLog.set(`ptyWrite:${data}`);
    },
    ptyResize: async () => undefined,
    ptyClose: async () => {
      lastEventLog.set("ptyClose:ok");
    },
    revealInFinder: async (path) => {
      lastEventLog.set(`reveal:${path}`);
      return true;
    },
    localServerStatus: async () => ({
      phase: "stopped",
      url: null,
      dataDir: "/tmp/fdbase-local",
      pgBinDir: "/tmp/pg17/bin",
      bundledAvailable: true,
      error: null,
    }),
    localServerStart: async () => {
      lastEventLog.set("localServerStart:ok");
      return {
        phase: "running",
        url: "http://127.0.0.1:8787",
        dataDir: "/tmp/fdbase-local",
        pgBinDir: "/tmp/pg17/bin",
        bundledAvailable: true,
        error: null,
      };
    },
    trustList: async () => [
      { path: "/workspace/demo", level: "standard", label: "Demo Repo" },
    ],
    trustGrant: async (path, level, label) => {
      lastEventLog.set(`trustGrant:${path}:${level}`);
      return { path, level, label: label ?? null };
    },
    audioListDevices: async () => [
      { id: "mic-1", name: "MacBook Pro Microphone", kind: "mic", isDefault: true },
    ],
    audioStatus: async () => ({
      recording: false,
      mode: null,
      consentMode: null,
      enableCrossMeetingVoiceprint: false,
      durationSec: 0,
      spoolPendingCount: 0,
    }),
    audioStart: async (req) => {
      lastEventLog.set(`audioStart:${req.mode}:${req.consentMode}:vp=${String(req.enableCrossMeetingVoiceprint)}`);
      return {
        recording: true,
        mode: req.mode,
        consentMode: req.consentMode,
        enableCrossMeetingVoiceprint: false,
        durationSec: 1,
        spoolPendingCount: 0,
      };
    },
    audioStop: async () => {
      lastEventLog.set("audioStop:ok");
      return {
        recording: false,
        mode: null,
        consentMode: null,
        enableCrossMeetingVoiceprint: false,
        durationSec: 0,
        spoolPendingCount: 1,
      };
    },
    audioSpoolList: async () => [],
    watchList: async () => [],
    watchTencentPreset: async () => ({
      id: "tencent_meeting",
      label: "腾讯会议",
      localDir: "/Users/demo/Documents/TencentMeeting",
      exists: true,
      defaultRemotePrefix: "meetings/tencent",
      syncMode: "audio_import",
      stabilityWindowMs: 3000,
    }),
    watchAdd: async (req) => {
      const dir = req.localDir ?? req.localPath ?? req.path ?? "";
      const syncMode = req.syncMode ?? req.mode ?? "audio_import";
      lastEventLog.set(`watchAdd:${req.preset ?? dir}`);
      return {
        id: "w-1",
        localDir: dir,
        path: dir,
        syncMode,
        mode: syncMode,
        enabled: true,
        preset: req.preset ?? null,
      };
    },
  });

  const emitSamplePermission = () => {
    dispatchEdgeEvent({
      seq: 101,
      event_type: "local_run_event",
      ts_ms: Date.now(),
      payload: {
        type: "permission_request",
        runId: "run-mock-1",
        requestId: "req-42",
        toolName: "shell.exec",
        title: "允许执行 cargo test",
        payloadPreview: "cargo test --workspace",
        riskLevel: "medium",
      },
    });
  };

  const emitVoiceTranscript = () => {
    dispatchEdgeEvent({
      seq: 102,
      event_type: "voice_dictation_transcript",
      ts_ms: Date.now(),
      payload: {
        transcript: "请检查工作树差异",
      },
    });
  };

  const emitThinkingStart = () => {
    dispatchEdgeEvent({
      seq: 201,
      event_type: "local_run_event",
      ts_ms: Date.now(),
      payload: {
        runId: "zcode-1",
        type: "thinking_delta",
        delta: "第一步：梳理架构边界与依赖关系\n第二步：核对工具调用分组规则",
        elapsed_ms: 1400,
      },
    });
  };

  const emitToolGroup = () => {
    const now = Date.now();
    dispatchEdgeEvent({
      seq: 202,
      event_type: "local_run_event",
      ts_ms: now,
      payload: {
        runId: "zcode-1",
        type: "tool_call",
        toolCallId: "tc-read-1",
        toolName: "workspace.read_file",
        summary: "读取 ChatStreamPane.tsx",
        args: { path: "src/views/agent/ChatStreamPane.tsx" },
      },
    });
    dispatchEdgeEvent({
      seq: 203,
      event_type: "local_run_event",
      ts_ms: now + 120,
      payload: {
        runId: "zcode-1",
        type: "tool_result",
        toolCallId: "tc-read-1",
        toolName: "workspace.read_file",
        output: { lines: 410 },
        duration_ms: 120,
        isError: false,
      },
    });
    dispatchEdgeEvent({
      seq: 204,
      event_type: "local_run_event",
      ts_ms: now + 130,
      payload: {
        runId: "zcode-1",
        type: "tool_call",
        toolCallId: "tc-search-2",
        toolName: "core.workspace.search",
        summary: "检索 Tone UI 规范",
        args: { query: "G2 concentric radius" },
      },
    });
    dispatchEdgeEvent({
      seq: 205,
      event_type: "local_run_event",
      ts_ms: now + 280,
      payload: {
        runId: "zcode-1",
        type: "tool_result",
        toolCallId: "tc-search-2",
        toolName: "core.workspace.search",
        output: "命中 3 条 Tone UI 规范",
        duration_ms: 150,
        isError: false,
      },
    });
  };

  const emitThinkingFinish = () => {
    dispatchEdgeEvent({
      seq: 206,
      event_type: "local_run_event",
      ts_ms: Date.now(),
      payload: {
        runId: "zcode-1",
        type: "text_delta",
        delta: "已完成全面检查，所有组件就绪。",
      },
    });
    dispatchEdgeEvent({
      seq: 207,
      event_type: "local_run_event",
      ts_ms: Date.now(),
      payload: {
        runId: "zcode-1",
        type: "done",
      },
    });
  };

  return (
    <View class="flex-1 bg-background flex-col">
      <View class="px-3 py-1.5 bg-chrome border-b border-border flex-row items-center justify-between gap-2">
        <View class="flex-row items-center gap-1.5">
          <ToneButton
            variant="secondary"
            size="sm"
            label="Agent 视图"
            testID="harness-tab-agent"
            onPress={() => activeTab.set("agent")}
          />
          <ToneButton
            variant="secondary"
            size="sm"
            label="Settings 视图"
            testID="harness-tab-settings"
            onPress={() => activeTab.set("settings")}
          />
          <ToneButton
            variant="ghost"
            size="sm"
            label="切换检查器"
            testID="harness-toggle-inspector"
            onPress={() => toggleSidePane()}
          />
          <ToneButton
            variant="ghost"
            size="sm"
            label="模拟权限弹窗"
            testID="harness-emit-perm"
            onPress={emitSamplePermission}
          />
          <ToneButton
            variant="ghost"
            size="sm"
            label="切换语音可用"
            testID="harness-toggle-voice-avail"
            onPress={() => voiceAvailable.update((v) => !v)}
          />
          <ToneButton
            variant="ghost"
            size="sm"
            label="模拟语音转写"
            testID="harness-emit-voice"
            onPress={emitVoiceTranscript}
          />
          <ToneButton
            variant="ghost"
            size="sm"
            label="思考流"
            testID="harness-emit-thinking-start"
            onPress={emitThinkingStart}
          />
          <ToneButton
            variant="ghost"
            size="sm"
            label="工具组"
            testID="harness-emit-tool-group"
            onPress={emitToolGroup}
          />
          <ToneButton
            variant="ghost"
            size="sm"
            label="结束思考"
            testID="harness-emit-thinking-done"
            onPress={emitThinkingFinish}
          />
        </View>
        <View class="flex-row items-center gap-2">
          <Text testID="harness-keybinds" class="text-xs font-mono text-ink-tertiary">
            {`keybinds:${activeKeyBinds()}`}
          </Text>
          <Text testID="harness-log" class="text-xs font-mono text-ink-secondary">
            {`log:${lastEventLog()}`}
          </Text>
        </View>
      </View>

      <View class="flex-1 flex-row min-h-0">
        <If when={activeTab() === "agent"}>
          <ResizablePanelGroup axis="horizontal" class="flex-1 min-w-0 overflow-hidden bg-chrome" handleClass="w-[4px] bg-chrome" renderHandle={renderSidePaneResizeHandle}>
            <ResizablePanel minSize={360} class="flex-1 min-w-0 overflow-hidden">
              <AgentWorkbenchView />
            </ResizablePanel>
            <ResizablePanel size={sidePaneWidth()} minSize={SIDE_PANE_MIN_WIDTH} maxSize={SIDE_PANE_MAX_WIDTH} fixed={true} visible={effectiveSidePaneVisible()} class="flex-col overflow-hidden bg-chrome">
              <SidePaneHost />
            </ResizablePanel>
          </ResizablePanelGroup>
        </If>
        <If when={activeTab() === "settings"}>
          <SettingsView />
        </If>
      </View>
      <ToneToastHost />
    </View>
  );
}

mount(AgentTestHarness);
