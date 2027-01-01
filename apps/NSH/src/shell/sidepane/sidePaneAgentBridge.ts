/**
 * Thin bridge connecting `AgentWorkbenchStore` actions to the Global Companion Side Pane
 * with proper workspace vs session soft-binding scopes.
 */
import { t } from "../../lib/i18n";
import type { FdbResourceRef } from "../../views/agent/chatWorkspaceRefs";
import type { UnifiedToolStep } from "../../views/agent/zcodeChatModel";
import { openSidePaneTab } from "./sidePaneStore";

export interface AgentSidePaneBridgeDeps {
  getActiveConversationId: () => string;
  openLocalFilePreview: (relPath: string, line?: number | null, endLine?: number | null) => void;
  openFdbAssetPreview: (ref: FdbResourceRef) => Promise<void>;
  openWorktreeInTerminal: (worktreePath: string) => void;
  sendCodeToTerminal: (code: string) => void;
  openBackgroundTask: (taskId?: string | null) => void;
  openSubagentInspector: (step: UnifiedToolStep) => void;
  openDiagnosticsInspector: () => void;
  openRuntimeInspector: () => Promise<void>;
}

export function createAgentSidePaneBridge(deps: AgentSidePaneBridgeDeps) {
  const currentSessionId = () => deps.getActiveConversationId() || null;

  return {
    openFilePreview(relPath: string, line?: number | null, endLine?: number | null): void {
      deps.openLocalFilePreview(relPath, line, endLine);
      openSidePaneTab({
        key: `file:${relPath}`,
        kind: "local_file",
        title: relPath.split("/").pop() || relPath,
        subtitle: relPath,
        scope: "workspace",
        uri: relPath,
        meta: { relPath, line: line ?? null, endLine: endLine ?? line ?? null },
      });
    },
    async openFdbAssetPreview(ref: FdbResourceRef): Promise<void> {
      openSidePaneTab({
        key: ref.uri,
        kind: ref.kind === "table" ? "workspace_table" : "workspace_doc",
        title: ref.id,
        uri: ref.uri,
        scope: "workspace",
        meta: { nodeId: ref.id, targetId: ref.id, nodeKind: ref.kind, fromAgentAsset: true },
      });
      await deps.openFdbAssetPreview(ref);
    },
    openWorktreeInTerminal(worktreePath: string): void {
      deps.openWorktreeInTerminal(worktreePath);
      openSidePaneTab({
        key: "terminal:default",
        kind: "terminal",
        title: t("sidepane.launcher.terminal"),
        scope: "workspace",
        meta: { cwd: worktreePath },
      });
    },
    sendCodeToTerminal(code: string): void {
      deps.sendCodeToTerminal(code);
      openSidePaneTab({
        key: "terminal:default",
        kind: "terminal",
        title: t("sidepane.launcher.terminal"),
        scope: "workspace",
      });
    },
    openBackgroundTask(taskId?: string | null): void {
      deps.openBackgroundTask(taskId);
      openSidePaneTab({
        key: `bg_task:${taskId || "list"}`,
        kind: "terminal",
        title: t("agent.diff.bgShellsTab"),
        scope: "session",
        sessionId: currentSessionId(),
        meta: { isBgTask: true, bgTaskId: taskId ?? null },
      });
    },
    openSubagentInspector(step: UnifiedToolStep): void {
      deps.openSubagentInspector(step);
      openSidePaneTab({
        key: `subagent:${step.id}`,
        kind: "agent_chat",
        title: step.subagentType || step.summary || step.name,
        scope: "session",
        sessionId: currentSessionId(),
        meta: { isWorker: true, subagentStep: step },
      });
    },
    openDiagnosticsInspector(): void {
      deps.openDiagnosticsInspector();
      openSidePaneTab({
        key: "inspect:diagnostics",
        kind: "agent_inspect",
        title: t("settings.diag.title"),
        scope: "session",
        sessionId: currentSessionId(),
        meta: { mode: "diagnostics" },
      });
    },
    async openRuntimeInspector(): Promise<void> {
      openSidePaneTab({
        key: "inspect:runtime",
        kind: "agent_inspect",
        title: t("settings.runtime.title"),
        scope: "session",
        sessionId: currentSessionId(),
        meta: { mode: "runtime" },
      });
      await deps.openRuntimeInspector();
    },
  };
}
