/**
 * useWorkflowsController — Reactive state, API orchestration, deep-link routing (`workflowId`/`runId`),
 * and ⌘N shortcut controller for `WorkflowsView`.
 */
import { computed, effect, signal } from "nsh";
import {
  cancelWorkflowRun,
  type CreateWorkflowRequest,
  createWorkflow,
  deleteWorkflow,
  getWorkflowRun,
  listWorkflowRuns,
  listWorkflows,
  resumeWorkflowRun,
  retryWorkflowRun,
  triggerWorkflow,
  type UpdateWorkflowRequest,
  updateWorkflow,
  type WorkflowDefinitionSummary,
  type WorkflowRunDetail,
  type WorkflowRunSummary,
} from "../../api/workflows";
import { t } from "../../lib/i18n";
import {
  activeRouteParams,
  activeSpaceId,
  dataRefreshTick,
  newItemRequest,
  pushToast,
} from "../../lib/store";
import { filterWorkflows, type WorkflowTriggerFilter } from "./workflowsModel";

export type WorkflowMainTab = "dag" | "runs" | "sop";

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function useWorkflowsController() {
  const workflows = signal<WorkflowDefinitionSummary[]>([]);
  const loading = signal(false);
  const loadError = signal<string | null>(null);
  const searchQuery = signal("");
  const triggerFilter = signal<WorkflowTriggerFilter>("all");
  const selectedWorkflowId = signal<string | null>(null);
  const togglingWorkflowId = signal<string | null>(null);

  const activeTab = signal<WorkflowMainTab>("dag");
  const runs = signal<WorkflowRunSummary[]>([]);
  const loadingRuns = signal(false);
  const selectedRunId = signal<string | null>(null);
  const runDetail = signal<WorkflowRunDetail | null>(null);
  const loadingRunDetail = signal(false);
  const actionBusy = signal(false);

  // Overlays
  const editorOpen = signal(false);
  const editingWorkflow = signal<WorkflowDefinitionSummary | null>(null);
  const savingWorkflow = signal(false);
  const triggerDialogOpen = signal(false);
  const triggering = signal(false);
  const deleteConfirmOpen = signal(false);
  const deleting = signal(false);

  let loadSeq = 0;
  let runsSeq = 0;
  let detailSeq = 0;
  let lastSpaceId: string | null = null;
  let lastRefreshTick = dataRefreshTick();
  let lastNewSeq = newItemRequest().seq;
  let lastHandledDeepLinkKey = "";

  const filteredWorkflows = computed<WorkflowDefinitionSummary[]>(() =>
    filterWorkflows(workflows(), searchQuery(), triggerFilter()),
  );

  const selectedWorkflow = computed<WorkflowDefinitionSummary | null>(() => {
    const id = selectedWorkflowId();
    const list = workflows();
    if (id) {
      const hit = list.find((w) => w.id === id);
      if (hit) return hit;
    }
    return filteredWorkflows()[0] ?? list[0] ?? null;
  });

  const loadRunDetail = async (runId: string) => {
    const seq = ++detailSeq;
    selectedRunId.set(runId);
    loadingRunDetail.set(true);
    try {
      const detail = await getWorkflowRun(runId);
      if (seq !== detailSeq) return;
      runDetail.set(detail);
      runs.update((list) => {
        const exists = list.some((r) => r.id === detail.run.id);
        return exists
          ? list.map((r) => (r.id === detail.run.id ? detail.run : r))
          : [detail.run, ...list];
      });
    } catch (err) {
      if (seq !== detailSeq) return;
      pushToast({
        title: t("workflows.loadRunDetailFailed"),
        description: errText(err),
        severity: "danger",
      });
    } finally {
      if (seq === detailSeq) {
        loadingRunDetail.set(false);
      }
    }
  };

  const loadRunsForWorkflow = async (
    spaceId: string,
    workflowId: string | null,
    preserveRunId?: string | null,
  ) => {
    const seq = ++runsSeq;
    loadingRuns.set(true);
    try {
      const list = await listWorkflowRuns(spaceId, {
        workflowId: workflowId ?? undefined,
        limit: 50,
      });
      if (seq !== runsSeq) return;
      runs.set(list);
      const targetRunId =
        preserveRunId ??
        (selectedRunId() && list.some((r) => r.id === selectedRunId())
          ? selectedRunId()
          : list[0]?.id ?? null);
      if (targetRunId) {
        void loadRunDetail(targetRunId);
      } else {
        selectedRunId.set(null);
        runDetail.set(null);
      }
    } catch (err) {
      if (seq !== runsSeq) return;
      runs.set([]);
      pushToast({
        title: t("workflows.loadRunsFailed"),
        description: errText(err),
        severity: "danger",
      });
    } finally {
      if (seq === runsSeq) {
        loadingRuns.set(false);
      }
    }
  };

  const loadSpaceWorkflows = async (spaceId: string) => {
    const seq = ++loadSeq;
    loading.set(true);
    loadError.set(null);
    try {
      const list = await listWorkflows(spaceId);
      if (seq !== loadSeq || activeSpaceId() !== spaceId) return;
      workflows.set(list);

      const currentId = selectedWorkflowId();
      const validSelection =
        currentId && list.some((w) => w.id === currentId) ? currentId : list[0]?.id ?? null;
      selectedWorkflowId.set(validSelection);

      if (validSelection) {
        void loadRunsForWorkflow(spaceId, validSelection, selectedRunId());
      } else {
        runs.set([]);
        selectedRunId.set(null);
        runDetail.set(null);
      }
    } catch (err) {
      if (seq !== loadSeq) return;
      loadError.set(errText(err));
    } finally {
      if (seq === loadSeq) {
        loading.set(false);
      }
    }
  };

  // Load workflows on mount, space change, or dataRefreshTick
  effect(() => {
    const spaceId = activeSpaceId();
    const tick = dataRefreshTick();
    const spaceChanged = lastSpaceId !== spaceId;
    const tickChanged = tick !== lastRefreshTick;
    if (!spaceChanged && !tickChanged) return;

    lastSpaceId = spaceId;
    lastRefreshTick = tick;
    queueMicrotask(() => {
      if (spaceChanged) {
        selectedWorkflowId.set(null);
        selectedRunId.set(null);
        runDetail.set(null);
        runs.set([]);
      }
      void loadSpaceWorkflows(spaceId);
    });
  });

  // React to deep-link RouteParams (`workflowId`, `runId`, `anchor`)
  effect(() => {
    const params = activeRouteParams();
    const key = `${params.workflowId ?? ""}|${params.runId ?? ""}|${params.anchor ?? ""}`;
    if (key === lastHandledDeepLinkKey) return;
    lastHandledDeepLinkKey = key;

    const targetRunId =
      params.runId ||
      (params.anchor?.startsWith("workflows/")
        ? params.anchor.slice("workflows/".length)
        : undefined);

    if (params.workflowId) {
      const wfId = params.workflowId;
      queueMicrotask(() => {
        selectedWorkflowId.set(wfId);
        void loadRunsForWorkflow(activeSpaceId(), wfId, targetRunId ?? null);
      });
    }

    if (targetRunId) {
      queueMicrotask(() => {
        activeTab.set("runs");
        void getWorkflowRun(targetRunId)
          .then((detail) => {
            selectedWorkflowId.set(detail.run.workflow_id);
            selectedRunId.set(detail.run.id);
            runDetail.set(detail);
            runs.update((list) =>
              list.some((r) => r.id === detail.run.id)
                ? list.map((r) => (r.id === detail.run.id ? detail.run : r))
                : [detail.run, ...list],
            );
          })
          .catch(() => undefined);
      });
    }
  });

  // Contextual ⌘N opens Create Workflow sheet
  effect(() => {
    const req = newItemRequest();
    if (req.seq !== lastNewSeq) {
      lastNewSeq = req.seq;
      if (req.route === "workflows") {
        queueMicrotask(() => {
          editingWorkflow.set(null);
          editorOpen.set(true);
        });
      }
    }
  });

  const handleSelectWorkflow = (workflowId: string) => {
    if (selectedWorkflowId() === workflowId) return;
    selectedWorkflowId.set(workflowId);
    selectedRunId.set(null);
    runDetail.set(null);
    void loadRunsForWorkflow(activeSpaceId(), workflowId, null);
  };

  const handleToggleEnabled = async (wf: WorkflowDefinitionSummary, nextEnabled: boolean) => {
    togglingWorkflowId.set(wf.id);
    try {
      const updated = await updateWorkflow(wf.id, { enabled: nextEnabled });
      workflows.update((list) => list.map((item) => (item.id === updated.id ? updated : item)));
      pushToast({
        title: nextEnabled
          ? t("workflows.enabledToast", { name: updated.name })
          : t("workflows.disabledToast", { name: updated.name }),
        severity: "neutral",
      });
    } catch (err) {
      pushToast({
        title: t("common.updateFailed"),
        description: errText(err),
        severity: "danger",
      });
    } finally {
      togglingWorkflowId.set(null);
    }
  };

  const handleCreateSubmit = async (req: CreateWorkflowRequest) => {
    savingWorkflow.set(true);
    try {
      const created = await createWorkflow(req);
      workflows.update((list) => [created, ...list]);
      selectedWorkflowId.set(created.id);
      activeTab.set("dag");
      editorOpen.set(false);
      editingWorkflow.set(null);
      runs.set([]);
      selectedRunId.set(null);
      runDetail.set(null);
      pushToast({
        title: t("workflows.createdToast", { name: created.name }),
        severity: "success",
      });
    } catch (err) {
      pushToast({
        title: t("common.createFailed"),
        description: errText(err),
        severity: "danger",
      });
    } finally {
      savingWorkflow.set(false);
    }
  };

  const handleUpdateSubmit = async (workflowId: string, req: UpdateWorkflowRequest) => {
    savingWorkflow.set(true);
    try {
      const updated = await updateWorkflow(workflowId, req);
      workflows.update((list) => list.map((item) => (item.id === updated.id ? updated : item)));
      editorOpen.set(false);
      editingWorkflow.set(null);
      pushToast({
        title: t("workflows.updatedToast", { name: updated.name, version: updated.version }),
        severity: "success",
      });
    } catch (err) {
      pushToast({
        title: t("common.saveFailed"),
        description: errText(err),
        severity: "danger",
      });
    } finally {
      savingWorkflow.set(false);
    }
  };

  const handleDeleteConfirm = async () => {
    const target = selectedWorkflow();
    if (!target || deleting()) return;
    deleting.set(true);
    try {
      await deleteWorkflow(target.id);
      const remaining = workflows().filter((w) => w.id !== target.id);
      workflows.set(remaining);
      deleteConfirmOpen.set(false);
      const nextId = remaining[0]?.id ?? null;
      selectedWorkflowId.set(nextId);
      selectedRunId.set(null);
      runDetail.set(null);
      if (nextId) {
        void loadRunsForWorkflow(activeSpaceId(), nextId, null);
      } else {
        runs.set([]);
      }
      pushToast({
        title: t("workflows.deletedToast", { name: target.name }),
        severity: "neutral",
      });
    } catch (err) {
      pushToast({
        title: t("workflows.deleteFailed"),
        description: errText(err),
        severity: "danger",
      });
    } finally {
      deleting.set(false);
    }
  };

  const handleTriggerSubmit = async (payload: {
    input_json: Record<string, unknown>;
    idempotency_key?: string;
  }) => {
    const target = selectedWorkflow();
    if (!target || triggering()) return;
    triggering.set(true);
    try {
      const detail = await triggerWorkflow(target.id, payload);
      triggerDialogOpen.set(false);
      activeTab.set("runs");
      selectedRunId.set(detail.run.id);
      runDetail.set(detail);
      runs.update((list) => [detail.run, ...list.filter((r) => r.id !== detail.run.id)]);
      pushToast({
        title: t("workflows.triggeredToast", { name: target.name }),
        severity: detail.run.status === "waiting_approval" ? "warning" : "success",
      });
    } catch (err) {
      pushToast({
        title: t("workflows.triggerFailed"),
        description: errText(err),
        severity: "danger",
      });
    } finally {
      triggering.set(false);
    }
  };

  const handleCancelRun = async (runId: string) => {
    actionBusy.set(true);
    try {
      const detail = await cancelWorkflowRun(runId, { reason: "Cancelled by user in NSH Desktop" });
      runDetail.set(detail);
      runs.update((list) => list.map((r) => (r.id === detail.run.id ? detail.run : r)));
      pushToast({ title: t("workflows.runCancelledToast"), severity: "neutral" });
    } catch (err) {
      pushToast({
        title: t("workflows.cancelFailed"),
        description: errText(err),
        severity: "danger",
      });
    } finally {
      actionBusy.set(false);
    }
  };

  const handleRetryRun = async (runId: string, fromScratch: boolean) => {
    actionBusy.set(true);
    try {
      const detail = await retryWorkflowRun(runId, { from_scratch: fromScratch });
      selectedRunId.set(detail.run.id);
      runDetail.set(detail);
      runs.update((list) => {
        const exists = list.some((r) => r.id === detail.run.id);
        return exists
          ? list.map((r) => (r.id === detail.run.id ? detail.run : r))
          : [detail.run, ...list];
      });
      pushToast({ title: t("workflows.runRetriedToast"), severity: "success" });
    } catch (err) {
      pushToast({
        title: t("workflows.retryFailed"),
        description: errText(err),
        severity: "danger",
      });
    } finally {
      actionBusy.set(false);
    }
  };

  const handleResumeRun = async (
    runId: string,
    stepRunId: string,
    approved: boolean,
    note: string,
  ) => {
    actionBusy.set(true);
    try {
      const detail = await resumeWorkflowRun(runId, {
        step_run_id: stepRunId,
        approved,
        ...(note ? { note } : {}),
      });
      runDetail.set(detail);
      runs.update((list) => list.map((r) => (r.id === detail.run.id ? detail.run : r)));
      pushToast({
        title: approved ? t("workflows.hitlApprovedToast") : t("workflows.hitlRejectedToast"),
        severity: approved ? "success" : "warning",
      });
    } catch (err) {
      pushToast({
        title: t("workflows.resumeFailed"),
        description: errText(err),
        severity: "danger",
      });
    } finally {
      actionBusy.set(false);
    }
  };

  return {
    workflows,
    filteredWorkflows,
    selectedWorkflow,
    loading,
    loadError,
    searchQuery,
    triggerFilter,
    togglingWorkflowId,
    activeTab,
    runs,
    loadingRuns,
    selectedRunId,
    runDetail,
    loadingRunDetail,
    actionBusy,
    editorOpen,
    editingWorkflow,
    savingWorkflow,
    triggerDialogOpen,
    triggering,
    deleteConfirmOpen,
    deleting,
    loadSpaceWorkflows,
    loadRunsForWorkflow,
    loadRunDetail,
    handleSelectWorkflow,
    handleToggleEnabled,
    handleCreateSubmit,
    handleUpdateSubmit,
    handleDeleteConfirm,
    handleTriggerSubmit,
    handleCancelRun,
    handleRetryRun,
    handleResumeRun,
  };
}
