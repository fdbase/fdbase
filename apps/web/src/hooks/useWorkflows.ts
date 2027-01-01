import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { humanizeApiError } from '../api/client';
import type { SpaceId } from '../api/types';
import {
  cancelWorkflowRun,
  createWorkflow,
  deleteWorkflow,
  getWorkflowRun,
  listWorkflowRuns,
  listWorkflows,
  resumeWorkflowRun,
  retryWorkflowRun,
  triggerWorkflow,
  updateWorkflow,
  type CancelWorkflowRunRequest,
  type CreateWorkflowRequest,
  type ResumeWorkflowRequest,
  type RetryWorkflowRunRequest,
  type UpdateWorkflowRequest,
  type WorkflowDefinitionSummary,
  type WorkflowId,
  type WorkflowRunDetail,
  type WorkflowRunId,
  type WorkflowRunSummary,
} from '../api/workflows';
import { useAppRealtime } from '../state/app-store';

export type WorkflowsPhase =
  | 'idle'
  | 'loading'
  | 'saving'
  | 'running'
  | 'resuming'
  | 'cancelling'
  | 'retrying'
  | 'deleting';

export function useWorkflows(spaceId: SpaceId | null) {
  const { resyncEpoch } = useAppRealtime();
  const [workflows, setWorkflows] = useState<WorkflowDefinitionSummary[]>([]);
  const [selectedWorkflowId, setSelectedWorkflowId] =
    useState<WorkflowId | null>(null);
  const [runs, setRuns] = useState<WorkflowRunSummary[]>([]);
  const [selectedRunDetail, setSelectedRunDetail] =
    useState<WorkflowRunDetail | null>(null);
  const [latestRunDetail, setLatestRunDetail] =
    useState<WorkflowRunDetail | null>(null);
  const [phase, setPhase] = useState<WorkflowsPhase>('idle');
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    setSelectedWorkflowId(null);
    setRuns([]);
    setSelectedRunDetail(null);
    setLatestRunDetail(null);
    setError(null);
    setNotice(null);
  }, [spaceId]);

  const loadWorkflows = useCallback(
    async (signal?: AbortSignal): Promise<WorkflowDefinitionSummary[]> => {
      if (!spaceId) {
        setWorkflows([]);
        setSelectedWorkflowId(null);
        setRuns([]);
        setSelectedRunDetail(null);
        setLatestRunDetail(null);
        return [];
      }
      setPhase('loading');
      setError(null);
      try {
        const list = await listWorkflows(spaceId, signal);
        if (signal?.aborted) return [];
        setWorkflows(list);
        setSelectedWorkflowId((prev) =>
          prev && list.some((wf) => wf.id === prev)
            ? prev
            : (list[0]?.id ?? null),
        );
        return list;
      } catch (err) {
        if (signal?.aborted) return [];
        setError(humanizeApiError(err));
        return [];
      } finally {
        if (!signal?.aborted) setPhase('idle');
      }
    },
    [spaceId],
  );

  const loadRuns = useCallback(
    async (
      workflowId?: WorkflowId | null,
      signal?: AbortSignal,
    ): Promise<WorkflowRunSummary[]> => {
      if (!spaceId) {
        setRuns([]);
        setLatestRunDetail(null);
        return [];
      }
      try {
        const list = await listWorkflowRuns(
          spaceId,
          workflowId ?? undefined,
          signal,
        );
        if (signal?.aborted) return [];
        setRuns(list);
        if (list.length > 0) {
          getWorkflowRun(list[0].id, signal)
            .then((detail) => {
              if (!signal?.aborted) setLatestRunDetail(detail);
            })
            .catch(() => {});
        } else {
          setLatestRunDetail(null);
        }
        return list;
      } catch (err) {
        if (signal?.aborted) return [];
        setError(humanizeApiError(err));
        return [];
      }
    },
    [spaceId],
  );

  useEffect(() => {
    const controller = new AbortController();
    void loadWorkflows(controller.signal);
    return () => controller.abort();
  }, [loadWorkflows]);

  useEffect(() => {
    if (!spaceId) return;
    setSelectedRunDetail(null);
    setLatestRunDetail(null);
    const controller = new AbortController();
    void loadRuns(selectedWorkflowId, controller.signal);
    return () => controller.abort();
  }, [loadRuns, selectedWorkflowId, spaceId]);

  const lastResyncEpochRef = useRef(resyncEpoch);
  useEffect(() => {
    if (resyncEpoch === 0 || resyncEpoch === lastResyncEpochRef.current) return;
    lastResyncEpochRef.current = resyncEpoch;
    if (!spaceId) return;
    const controller = new AbortController();
    void loadWorkflows(controller.signal);
    void loadRuns(selectedWorkflowId, controller.signal);
    return () => controller.abort();
  }, [loadRuns, loadWorkflows, resyncEpoch, selectedWorkflowId, spaceId]);

  const syncRunDetail = useCallback((detail: WorkflowRunDetail) => {
    setSelectedRunDetail(detail);
    setLatestRunDetail((prev) =>
      !prev || prev.run.id === detail.run.id ? detail : prev,
    );
    setRuns((prev) =>
      prev.some((item) => item.id === detail.run.id)
        ? prev.map((item) => (item.id === detail.run.id ? detail.run : item))
        : [detail.run, ...prev],
    );
  }, []);

  const runMutation = useCallback(
    async <T,>(
      nextPhase: WorkflowsPhase,
      task: () => Promise<T>,
      successNotice?: (result: T) => string | null,
    ): Promise<T> => {
      setPhase(nextPhase);
      setError(null);
      setNotice(null);
      try {
        const res = await task();
        const msg = successNotice?.(res);
        if (msg) setNotice(msg);
        return res;
      } catch (err) {
        setError(humanizeApiError(err));
        throw err;
      } finally {
        setPhase('idle');
      }
    },
    [],
  );

  const refresh = useCallback(async () => {
    const list = await loadWorkflows();
    const targetId =
      selectedWorkflowId && list.some((wf) => wf.id === selectedWorkflowId)
        ? selectedWorkflowId
        : (list[0]?.id ?? null);
    await loadRuns(targetId);
    if (selectedRunDetail) {
      try {
        syncRunDetail(await getWorkflowRun(selectedRunDetail.run.id));
      } catch {
        setSelectedRunDetail(null);
      }
    }
  }, [
    loadRuns,
    loadWorkflows,
    selectedRunDetail,
    selectedWorkflowId,
    syncRunDetail,
  ]);

  const handleCreateWorkflow = useCallback(
    (req: CreateWorkflowRequest) =>
      runMutation(
        'saving',
        async () => {
          const created = await createWorkflow(req);
          setWorkflows((prev) => [created, ...prev]);
          setSelectedWorkflowId(created.id);
          await loadRuns(created.id);
          return created;
        },
        (created) => `已创建工作流「${created.name}」。`,
      ),
    [loadRuns, runMutation],
  );

  const handleUpdateWorkflow = useCallback(
    (id: WorkflowId, req: UpdateWorkflowRequest) =>
      runMutation(
        'saving',
        async () => {
          const updated = await updateWorkflow(id, req);
          setWorkflows((prev) =>
            prev.map((item) => (item.id === updated.id ? updated : item)),
          );
          return updated;
        },
        (updated) => `已更新工作流「${updated.name}」（v${updated.version}）。`,
      ),
    [runMutation],
  );

  const handleDeleteWorkflow = useCallback(
    (id: WorkflowId) =>
      runMutation(
        'deleting',
        async () => {
          await deleteWorkflow(id);
          setWorkflows((prev) => {
            const next = prev.filter((item) => item.id !== id);
            if (selectedWorkflowId === id) {
              setSelectedWorkflowId(next[0]?.id ?? null);
            }
            return next;
          });
          setSelectedRunDetail(null);
          setLatestRunDetail(null);
        },
        () => '工作流已删除。',
      ),
    [runMutation, selectedWorkflowId],
  );

  const triggerSelected = useCallback(
    async (
      inputJson?: unknown,
      idempotencyKey?: string | null,
    ): Promise<WorkflowRunDetail | null> => {
      if (!selectedWorkflowId) return null;
      return runMutation(
        'running',
        async () => {
          const detail = await triggerWorkflow(selectedWorkflowId, inputJson, {
            idempotencyKey,
          });
          setLatestRunDetail(detail);
          syncRunDetail(detail);
          return detail;
        },
        (detail) => {
          if (detail.run.status === 'waiting_approval') {
            return '工作流已挂起，等待审批确认后继续执行。';
          }
          if (detail.run.status === 'succeeded') {
            return '工作流执行完成，所有节点检查点已落盘。';
          }
          if (detail.run.status === 'failed') {
            return '工作流执行失败，请在运行账本中查看失败节点详情。';
          }
          return '已触发工作流运行。';
        },
      );
    },
    [runMutation, selectedWorkflowId, syncRunDetail],
  );

  const openRunDetail = useCallback(
    (runId: WorkflowRunId) =>
      runMutation('loading', async () => {
        const detail = await getWorkflowRun(runId);
        syncRunDetail(detail);
        return detail;
      }),
    [runMutation, syncRunDetail],
  );

  const handleResumeRun = useCallback(
    (runId: WorkflowRunId, req: ResumeWorkflowRequest) =>
      runMutation(
        'resuming',
        async () => {
          const detail = await resumeWorkflowRun(runId, req);
          syncRunDetail(detail);
          return detail;
        },
        () =>
          req.approved === false
            ? '已拒绝该审批节点，工作流已终止。'
            : '已从断点恢复工作流执行。',
      ),
    [runMutation, syncRunDetail],
  );

  const handleCancelRun = useCallback(
    (runId: WorkflowRunId, req?: CancelWorkflowRunRequest) =>
      runMutation(
        'cancelling',
        async () => {
          const detail = await cancelWorkflowRun(runId, req);
          syncRunDetail(detail);
          return detail;
        },
        () => '已取消该工作流运行。',
      ),
    [runMutation, syncRunDetail],
  );

  const handleRetryRun = useCallback(
    (runId: WorkflowRunId, req?: RetryWorkflowRunRequest) =>
      runMutation(
        'retrying',
        async () => {
          const detail = await retryWorkflowRun(runId, req);
          syncRunDetail(detail);
          return detail;
        },
        (detail) =>
          detail.run.status === 'waiting_approval'
            ? '已重试工作流，当前等待审批确认。'
            : detail.run.status === 'succeeded'
              ? '重试执行完成。'
              : '已重新提交工作流执行。',
      ),
    [runMutation, syncRunDetail],
  );

  const selectedWorkflow = useMemo<WorkflowDefinitionSummary | null>(
    () => workflows.find((wf) => wf.id === selectedWorkflowId) ?? null,
    [selectedWorkflowId, workflows],
  );

  return {
    workflows,
    selectedWorkflowId,
    setSelectedWorkflowId,
    selectedWorkflow,
    runs,
    selectedRunDetail,
    activeDagRunDetail: selectedRunDetail ?? latestRunDetail,
    clearSelectedRunDetail: () => setSelectedRunDetail(null),
    phase,
    error,
    notice,
    clearError: () => setError(null),
    clearNotice: () => setNotice(null),
    createWorkflow: handleCreateWorkflow,
    updateWorkflow: handleUpdateWorkflow,
    deleteWorkflow: handleDeleteWorkflow,
    triggerSelected,
    openRunDetail,
    resumeRun: handleResumeRun,
    cancelRun: handleCancelRun,
    retryRun: handleRetryRun,
    refresh,
  };
}
