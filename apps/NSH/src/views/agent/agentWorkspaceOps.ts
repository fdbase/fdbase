/**
 * Git Diff/Stage/Discard/Commit, Worktree Audit/Orphans, Dynamic ContextDock,
 * Runtime Inspector, Voice Dictation, and Limits/Fallback controller for `agentState.ts`.
 */
import { batch, type Signal } from "nsh";
import { apiClient } from "../../lib/api";
import { t } from "../../lib/i18n";
import { nativeBridge } from "../../lib/native";
import { activeRecording, activeSpaceId, navigate, pushToast } from "../../lib/store";
import type {
  EffectiveRuntimeSnapshot,
  ExecutionPermissionMode,
  FallbackProfile,
  GitDiscardOptions,
  GitStatusInfo,
  MemoryHubMcpBridgeConfig,
  ReasoningEffortLevel,
  UsageLimitInfo,
  WorktreeAuditReport,
  WorktreeInfo,
} from "../../lib/types";
import { BUILTIN_ZEROCLAW_ID } from "./agentEdgeReducer";
import type { DynamicInspectorTab, InspectorTab } from "./agentTypes";
import type { AssetPreviewTarget } from "./AssetPreviewPane";
import { animateAgentLayout } from "./motionPresets";
import type { UnifiedToolStep } from "./zcodeChatModel";

function formatBytesHuman(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export interface AgentWorkspaceOpsContext {
  activeConversationId: Signal<string>;
  selectedEngineId: Signal<string>;
  selectedModelId: Signal<string | null>;
  reasoningEffort: Signal<ReasoningEffortLevel>;
  permissionMode: Signal<ExecutionPermissionMode>;
  memoryHubEnabled: Signal<boolean>;
  activeRunId: Signal<string | null>;
  effectiveRuntime: Signal<EffectiveRuntimeSnapshot | null>;
  loadingRuntime: Signal<boolean>;
  staleConfigEpoch: Signal<number | null>;
  repoRoot: Signal<string>;
  terminalCwd: Signal<string>;
  pendingTerminalInsert: Signal<{ seq: number; command: string } | null>;
  gitStatus: Signal<GitStatusInfo | null>;
  selectedDiffPath: Signal<string | null>;
  diffThreadId: Signal<string | null>;
  worktrees: Signal<WorktreeInfo[]>;
  worktreeAudit: Signal<WorktreeAuditReport | null>;
  loadingWorktreeAudit: Signal<boolean>;
  activeWorktreeThreadId: Signal<string | null>;
  diffPatch: Signal<string>;
  diffStats: Signal<{ added: number; deleted: number }>;
  fallbackProfiles: Signal<FallbackProfile[]>;
  usageLimits: Signal<UsageLimitInfo[]>;
  voiceDictationActive: Signal<boolean>;
  voiceDictationTranscript: Signal<{ seq: number; text: string } | null>;
  inspectorOpen: Signal<boolean>;
  inspectorTab: Signal<InspectorTab>;
  openDynamicTabs: Signal<DynamicInspectorTab[]>;
  previewTarget: Signal<AssetPreviewTarget | null>;
  selectedBgTaskId: Signal<string | null>;
  inspectedSubagent: Signal<UnifiedToolStep | null>;
  loadingDiff: Signal<boolean>;
  loadingWorktrees: Signal<boolean>;
  buildMemoryHubBridge: () => MemoryHubMcpBridgeConfig | null;
  cancelActiveRun: () => Promise<void>;
}

export function createAgentWorkspaceOps(ctx: AgentWorkspaceOpsContext) {
  let voiceSeq = 0;
  let terminalInsertSeq = 0;
  let previewFocusSeq = 0;
  let lastDispatchedPrompt = "";
  let lastDispatchedAt = 0;
  const voiceTranscriptListeners = new Set<(text: string) => void>();

  const emitVoiceTranscript = (text: string) => {
    const clean = text.trim();
    if (!clean) return;
    voiceSeq += 1;
    ctx.voiceDictationTranscript.set({ seq: voiceSeq, text: clean });
    for (const listener of voiceTranscriptListeners) {
      listener(clean);
    }
  };

  const onVoiceTranscript = (listener: (text: string) => void): (() => void) => {
    voiceTranscriptListeners.add(listener);
    return () => {
      voiceTranscriptListeners.delete(listener);
    };
  };

  const dispatchVoiceDictation = async (transcript: string): Promise<string | null> => {
    const clean = transcript.trim();
    if (!clean) return null;
    const engine = ctx.selectedEngineId().startsWith("harness:")
      ? ctx.selectedEngineId().slice("harness:".length)
      : undefined;
    try {
      const res = await nativeBridge.voiceDictationDispatch({
        transcript: clean,
        cwd: ctx.repoRoot().trim() || ".",
        engine,
        threadId: ctx.activeWorktreeThreadId() ?? (ctx.activeConversationId() || undefined),
      });
      if (!res.accepted || !res.prompt) return null;
      lastDispatchedPrompt = res.prompt;
      lastDispatchedAt = Date.now();
      emitVoiceTranscript(res.prompt);
      return res.prompt;
    } catch (err) {
      pushToast({
        title: t("agent.voice.dispatchFailed"),
        description: err instanceof Error ? err.message : String(err),
        severity: "danger",
      });
      return null;
    }
  };

  const handleVoiceDispatchedEvent = (prompt: string) => {
    if (!prompt) return;
    if (prompt === lastDispatchedPrompt && Date.now() - lastDispatchedAt < 500) {
      return;
    }
    emitVoiceTranscript(prompt);
  };

  const toggleVoiceDictation = async () => {
    if (ctx.voiceDictationActive()) {
      try {
        const stopped = await nativeBridge.audioStop();
        const maybeTranscript =
          stopped && typeof (stopped as unknown as Record<string, unknown>).transcript === "string"
            ? String((stopped as unknown as Record<string, unknown>).transcript).trim()
            : "";
        if (maybeTranscript) {
          await dispatchVoiceDictation(maybeTranscript);
        }
      } finally {
        batch(() => {
          ctx.voiceDictationActive.set(false);
          activeRecording.set(false);
        });
      }
      return;
    }
    try {
      const status = await nativeBridge.voiceDictationStatus();
      if (!status.available || !status.readyForDispatch) {
        pushToast({
          title: t("agent.voiceStartA11y"),
          description: t("agent.voice.unavailable"),
          severity: "warning",
        });
        return;
      }
    } catch {
      pushToast({
        title: t("agent.voiceStartA11y"),
        description: t("agent.voice.unavailable"),
        severity: "warning",
      });
      return;
    }
    try {
      await nativeBridge.audioStart({
        mode: "mic",
        consentMode: "explicit_banner",
        enableCrossMeetingVoiceprint: false,
      });
      batch(() => {
        ctx.voiceDictationActive.set(true);
        activeRecording.set(true);
      });
    } catch (err) {
      pushToast({
        title: t("agent.err.micFailed"),
        description: err instanceof Error ? err.message : String(err),
        severity: "danger",
      });
    }
  };

  const loadWorktrees = async () => {
    const root = ctx.repoRoot().trim();
    if (!root) {
      ctx.worktrees.set([]);
      return;
    }
    ctx.loadingWorktrees.set(true);
    try {
      const list = await nativeBridge.worktreeList(root);
      ctx.worktrees.set(list);
    } catch {
      // keep current list
    } finally {
      ctx.loadingWorktrees.set(false);
    }
  };

  const auditWorktrees = async () => {
    const root = ctx.repoRoot().trim();
    if (!root) {
      ctx.worktreeAudit.set(null);
      return;
    }
    ctx.loadingWorktreeAudit.set(true);
    try {
      const report = await nativeBridge.worktreeAudit(root);
      ctx.worktreeAudit.set(report);
    } catch {
      // ignore if unsupported
    } finally {
      ctx.loadingWorktreeAudit.set(false);
    }
  };

  const createWorktree = async (threadId: string, baseRef?: string, carryChanges = false) => {
    const cleanId = threadId.trim();
    const root = ctx.repoRoot().trim();
    if (!cleanId || !root) return;
    try {
      const created = await nativeBridge.worktreeCreate({
        repoRoot: root,
        threadId: cleanId,
        baseRef: baseRef?.trim() || undefined,
        carryChanges,
        applyWorktreeInclude: true,
      });
      animateAgentLayout(160);
      batch(() => {
        ctx.worktrees.update((list) => [
          created,
          ...list.filter((w) => w.threadId !== created.threadId),
        ]);
        ctx.activeWorktreeThreadId.set(created.threadId);
      });
      void auditWorktrees();
    } catch (err) {
      pushToast({
        title: t("agent.err.createWorktreeFailed"),
        description: err instanceof Error ? err.message : String(err),
        severity: "danger",
      });
    }
  };

  const cleanupWorktree = async (threadId: string, force = false) => {
    const root = ctx.repoRoot().trim();
    if (!root) return;
    try {
      await nativeBridge.worktreeCleanup({ repoRoot: root, threadId, force });
      animateAgentLayout(160);
      batch(() => {
        ctx.worktrees.update((list) => list.filter((w) => w.threadId !== threadId));
        if (ctx.activeWorktreeThreadId() === threadId) ctx.activeWorktreeThreadId.set(null);
        if (ctx.diffThreadId() === threadId) ctx.diffThreadId.set(null);
      });
      void auditWorktrees();
    } catch (err) {
      const raw = err instanceof Error ? err.message : String(err);
      const isOccupied = /occupied|active_run|active_pty|in_use/i.test(raw);
      pushToast({
        title: t("agent.err.cleanupWorktreeFailed"),
        description: isOccupied ? t("agent.worktree.occupiedError") : raw,
        severity: "danger",
      });
    }
  };

  const cleanupOrphanWorktrees = async () => {
    const root = ctx.repoRoot().trim();
    if (!root) return;
    try {
      const res = await nativeBridge.worktreeCleanupOrphans(root);
      pushToast({
        title: t("agent.worktree.cleanedToast", {
          count: res.removedThreadIds.length,
          size: formatBytesHuman(res.freedBytes),
        }),
        severity: "success",
      });
      await Promise.all([loadWorktrees(), auditWorktrees()]);
    } catch (err) {
      pushToast({
        title: t("agent.worktree.cleanupOrphans"),
        description: err instanceof Error ? err.message : String(err),
        severity: "danger",
      });
    }
  };

  const loadDiff = async (threadId?: string | null, filePath?: string | null) => {
    const root = ctx.repoRoot().trim();
    if (!root) {
      batch(() => {
        ctx.gitStatus.set(null);
        ctx.diffPatch.set("");
        ctx.diffStats.set({ added: 0, deleted: 0 });
      });
      return;
    }
    const targetThread = threadId !== undefined ? threadId : ctx.diffThreadId();
    const targetFile = filePath !== undefined ? filePath : ctx.selectedDiffPath();
    batch(() => {
      ctx.diffThreadId.set(targetThread);
      ctx.selectedDiffPath.set(targetFile);
      ctx.loadingDiff.set(true);
    });
    try {
      if (!targetThread) {
        const [st, diff] = await Promise.all([
          nativeBridge.gitStatus(root).catch(() => null),
          nativeBridge.gitDiff(root, targetFile ? { path: targetFile } : undefined),
        ]);
        batch(() => {
          if (st) ctx.gitStatus.set(st);
          ctx.diffPatch.set(diff.patch ?? "");
          ctx.diffStats.set({
            added: diff.stats?.added ?? 0,
            deleted: diff.stats?.deleted ?? 0,
          });
        });
        return;
      }

      const res = await nativeBridge.worktreeDiff(root, targetThread);
      batch(() => {
        ctx.diffPatch.set(res.patch ?? "");
        ctx.diffStats.set(res.stats ?? { added: 0, deleted: 0 });
      });
    } catch {
      batch(() => {
        ctx.diffPatch.set("");
        ctx.diffStats.set({ added: 0, deleted: 0 });
      });
    } finally {
      ctx.loadingDiff.set(false);
    }
  };

  const stageFiles = async (paths?: string[]) => {
    const root = ctx.repoRoot().trim();
    if (!root) return;
    try {
      await nativeBridge.gitStage(root, paths);
      await loadDiff(null, ctx.selectedDiffPath());
    } catch (err) {
      pushToast({
        title: t("agent.diff.stage"),
        description: err instanceof Error ? err.message : String(err),
        severity: "danger",
      });
    }
  };

  const unstageFiles = async (paths?: string[]) => {
    const root = ctx.repoRoot().trim();
    if (!root) return;
    try {
      await nativeBridge.gitUnstage(root, paths);
      await loadDiff(null, ctx.selectedDiffPath());
    } catch (err) {
      pushToast({
        title: t("agent.diff.unstage"),
        description: err instanceof Error ? err.message : String(err),
        severity: "danger",
      });
    }
  };

  const discardFiles = async (opts: GitDiscardOptions) => {
    const root = ctx.repoRoot().trim();
    if (!root) return;
    try {
      await nativeBridge.gitDiscard(root, opts);
      await loadDiff(null, null);
    } catch (err) {
      pushToast({
        title: t("agent.diff.discard"),
        description: err instanceof Error ? err.message : String(err),
        severity: "danger",
      });
    }
  };

  const commitStaged = async (message: string): Promise<boolean> => {
    const root = ctx.repoRoot().trim();
    const clean = message.trim();
    if (!root || !clean) return false;
    try {
      const res = await nativeBridge.gitCommit(root, clean);
      pushToast({
        title: t("agent.diff.committedToast", { sha: res.shortSha || res.sha.slice(0, 7) }),
        severity: "success",
      });
      await loadDiff(null, null);
      return true;
    } catch (err) {
      pushToast({
        title: t("agent.diff.commit"),
        description: err instanceof Error ? err.message : String(err),
        severity: "danger",
      });
      return false;
    }
  };

  const ensureDynamicTab = (tab: DynamicInspectorTab) => {
    ctx.openDynamicTabs.update((prev) => (prev.includes(tab) ? prev : [...prev, tab]));
    batch(() => {
      ctx.inspectorTab.set(tab);
      ctx.inspectorOpen.set(true);
    });
  };

  const closeDynamicDockTab = (tab: DynamicInspectorTab) => {
    ctx.openDynamicTabs.update((prev) => prev.filter((item) => item !== tab));
    if (ctx.inspectorTab() === tab) {
      ctx.inspectorTab.set("diff");
    }
  };

  const openWorktreeInTerminal = (worktreePath: string) => {
    batch(() => {
      ctx.terminalCwd.set(worktreePath);
      ctx.inspectorTab.set("terminal");
      ctx.inspectorOpen.set(true);
    });
  };

  const sendCodeToTerminal = (code: string) => {
    const sanitized = code.replace(/[\r\n]+$/, "");
    if (!sanitized) return;
    terminalInsertSeq += 1;
    batch(() => {
      ctx.pendingTerminalInsert.set({ seq: terminalInsertSeq, command: sanitized });
      ctx.inspectorTab.set("terminal");
      ctx.inspectorOpen.set(true);
    });
  };

  const saveCodeAsPage = async (code: string, language = "text") => {
    const title = `Code Snippet (${language || "text"})`;
    try {
      const created = await apiClient.createKbNode(activeSpaceId(), {
        title,
        kind: "page",
        content_markdown: `\`\`\`${language}\n${code}\n\`\`\``,
      });
      pushToast({
        title: t("agent.code.savedPageToast", { title: created.title || title }),
        severity: "success",
        actionLabel: t("common.open"),
        onAction: () => navigate("workspace", { pageId: created.id }),
      });
    } catch (err) {
      pushToast({
        title: t("agent.code.saveAsPage"),
        description: err instanceof Error ? err.message : String(err),
        severity: "danger",
      });
    }
  };

  const openFilePreview = (relPath: string, line?: number | null, endLine?: number | null) => {
    previewFocusSeq += 1;
    ctx.previewTarget.set({
      relPath,
      line: line ?? null,
      endLine: endLine ?? line ?? null,
      focusRequestId: previewFocusSeq,
    });
    ensureDynamicTab("preview");
  };

  const openBackgroundTask = (taskId?: string | null) => {
    if (taskId) ctx.selectedBgTaskId.set(taskId);
    ensureDynamicTab("bg_tasks");
  };

  const openSubagentInspector = (step: UnifiedToolStep) => {
    ctx.inspectedSubagent.set(step);
    ensureDynamicTab("subagent");
  };

  const openDiagnosticsInspector = () => {
    ensureDynamicTab("diagnostics");
  };

  const inspectEffectiveRuntime = async (): Promise<EffectiveRuntimeSnapshot | null> => {
    ctx.loadingRuntime.set(true);
    try {
      const engine = ctx.selectedEngineId();
      const agentId = engine.startsWith("harness:")
        ? engine.slice("harness:".length)
        : BUILTIN_ZEROCLAW_ID;
      const mode = ctx.permissionMode();
      const snap = await nativeBridge.harnessInspectEffectiveRuntime({
        agentId,
        cwd: ctx.repoRoot().trim() || ".",
        model: ctx.selectedModelId() || undefined,
        reasoningEffort: ctx.reasoningEffort(),
        permissionMode: mode,
        planMode: mode === "plan",
        spaceId: activeSpaceId() || undefined,
        memoryHubEnabled: ctx.memoryHubEnabled(),
        memoryHubMcp: ctx.buildMemoryHubBridge(),
      });
      ctx.effectiveRuntime.set(snap);
      return snap;
    } catch {
      return null;
    } finally {
      ctx.loadingRuntime.set(false);
    }
  };

  const openRuntimeInspector = async () => {
    ensureDynamicTab("runtime");
    await inspectEffectiveRuntime();
  };

  const reconnectForConfigEpoch = async () => {
    if (ctx.activeRunId()) {
      await ctx.cancelActiveRun();
    }
    ctx.staleConfigEpoch.set(null);
    await inspectEffectiveRuntime();
  };

  const loadLimitsAndFallback = async () => {
    const [profiles, limits] = await Promise.all([
      nativeBridge.fallbackStatus().catch(() => [] as FallbackProfile[]),
      nativeBridge.usageLimits().catch(() => [] as UsageLimitInfo[]),
    ]);
    batch(() => {
      ctx.fallbackProfiles.set(profiles);
      ctx.usageLimits.set(limits);
    });
  };

  const dispose = () => {
    voiceTranscriptListeners.clear();
  };

  return {
    toggleVoiceDictation,
    dispatchVoiceDictation,
    onVoiceTranscript,
    handleVoiceDispatchedEvent,
    loadWorktrees,
    auditWorktrees,
    createWorktree,
    cleanupWorktree,
    cleanupOrphanWorktrees,
    loadDiff,
    stageFiles,
    unstageFiles,
    discardFiles,
    commitStaged,
    openWorktreeInTerminal,
    sendCodeToTerminal,
    saveCodeAsPage,
    openFilePreview,
    openBackgroundTask,
    openSubagentInspector,
    openDiagnosticsInspector,
    openRuntimeInspector,
    inspectEffectiveRuntime,
    reconnectForConfigEpoch,
    closeDynamicDockTab,
    loadLimitsAndFallback,
    dispose,
  };
}
