import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { humanizeApiError } from '../api/client';
import type { SpaceId } from '../api/types';
import {
  createWorkflow,
  deleteWorkflow,
  getWorkflowRun,
  listWorkflowRuns,
  listWorkflows,
  resumeWorkflowRun,
  triggerWorkflow,
  updateWorkflow,
  type CreateWorkflowRequest,
  type ResumeWorkflowRequest,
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
  | 'deleting';

export function useWorkflows(spaceId: SpaceId | null) {
  const { resyncEpoch } = useAppRealtime();
  const [workflows, setWorkflows] = useState<WorkflowDefinitionSummary[]>([]);
  const [selectedWorkflowId, setSelectedWorkflowId] =
    useState<WorkflowId | null>(null);
  const [runs, setRuns] = useState<WorkflowRunSummary[]>([]);
  const [selectedRunDetail, setSelectedRunDetail] =
    useState<WorkflowRunDetail | null>(null);
  const [phase, setPhase] = useState<WorkflowsPhase>('idle');
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    setSelectedWorkflowId(null);
    setRuns([]);
    setSelectedRunDetail(null);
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
        return [];
      }

      setPhase('loading');
      setError(null);
      try {
        const list = await listWorkflows(spaceId, signal);
        if (signal?.aborted) return [];
        setWorkflows(list);
        setSelectedWorkflowId((prev) => {
          if (prev && list.some((wf) => wf.id === prev)) {
            return prev;
          }
          return list[0]?.id ?? null;
        });
        return list;
      } catch (err) {
        if (signal?.aborted) return [];
        setError(humanizeApiError(err));
        return [];
      } finally {
        if (!signal?.aborted) {
          setPhase('idle');
        }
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
    const controller = new AbortController();
    void loadRuns(selectedWorkflowId, controller.signal);
    return () => controller.abort();
  }, [loadRuns, selectedWorkflowId, spaceId]);

  const lastResyncEpochRef = useRef(resyncEpoch);
  useEffect(() => {
    if (resyncEpoch === 0 || resyncEpoch === lastResyncEpochRef.current) {
      return;
    }
    lastResyncEpochRef.current = resyncEpoch;
    if (!spaceId) return;
    const controller = new AbortController();
    void loadWorkflows(controller.signal);
    void loadRuns(selectedWorkflowId, controller.signal);
    return () => controller.abort();
  }, [loadRuns, loadWorkflows, resyncEpoch, selectedWorkflowId, spaceId]);

  const refresh = useCallback(async () => {
    const list = await loadWorkflows();
    const targetId =
      selectedWorkflowId && list.some((wf) => wf.id === selectedWorkflowId)
        ? selectedWorkflowId
        : (list[0]?.id ?? null);
    await loadRuns(targetId);
    if (selectedRunDetail) {
      try {
        const refreshed = await getWorkflowRun(selectedRunDetail.run.id);
        setSelectedRunDetail(refreshed);
      } catch {
        setSelectedRunDetail(null);
      }
    }
  }, [loadRuns, loadWorkflows, selectedRunDetail, selectedWorkflowId]);

  const handleCreateWorkflow = useCallback(
    async (req: CreateWorkflowRequest): Promise<WorkflowDefinitionSummary> => {
      setPhase('saving');
      setError(null);
      setNotice(null);
      try {
        const created = await createWorkflow(req);
        setWorkflows((prev) => [created, ...prev]);
        setSelectedWorkflowId(created.id);
        setNotice(`已创建工作流「${created.name}」。`);
        await loadRuns(created.id);
        return created;
      } catch (err) {
        setError(humanizeApiError(err));
        throw err;
      } finally {
        setPhase('idle');
      }
    },
    [loadRuns],
  );

  const handleUpdateWorkflow = useCallback(
    async (
      id: WorkflowId,
      req: UpdateWorkflowRequest,
    ): Promise<WorkflowDefinitionSummary> => {
      setPhase('saving');
      setError(null);
      setNotice(null);
      try {
        const updated = await updateWorkflow(id, req);
        setWorkflows((prev) =>
          prev.map((item) => (item.id === updated.id ? updated : item)),
        );
        setNotice(`已更新工作流「${updated.name}」。`);
        return updated;
      } catch (err) {
        setError(humanizeApiError(err));
        throw err;
      } finally {
        setPhase('idle');
      }
    },
    [],
  );

  const handleDeleteWorkflow = useCallback(
    async (id: WorkflowId): Promise<void> => {
      setPhase('deleting');
      setError(null);
      setNotice(null);
      try {
        await deleteWorkflow(id);
        setWorkflows((prev) => {
          const next = prev.filter((item) => item.id !== id);
          if (selectedWorkflowId === id) {
            setSelectedWorkflowId(next[0]?.id ?? null);
          }
          return next;
        });
        setSelectedRunDetail(null);
        setNotice('工作流已删除。');
      } catch (err) {
        setError(humanizeApiError(err));
        throw err;
      } finally {
        setPhase('idle');
      }
    },
    [selectedWorkflowId],
  );

  const triggerSelected = useCallback(
    async (inputJson?: unknown): Promise<WorkflowRunDetail | null> => {
      if (!selectedWorkflowId) return null;
      setPhase('running');
      setError(null);
      setNotice(null);
      try {
        const detail = await triggerWorkflow(selectedWorkflowId, inputJson);
        setSelectedRunDetail(detail);
        setRuns((prev) => [
          detail.run,
          ...prev.filter((r) => r.id !== detail.run.id),
        ]);
        if (detail.run.status === 'waiting_approval') {
          setNotice('工作流已挂起，等待 HITL 审批确认后继续执行。');
        } else if (detail.run.status === 'succeeded') {
          setNotice('工作流执行完成，所有节点检查点已落盘。');
        } else if (detail.run.status === 'failed') {
          setNotice('工作流执行失败，请在运行账本中查看失败节点详情。');
        } else {
          setNotice('已触发工作流运行。');
        }
        return detail;
      } catch (err) {
        setError(humanizeApiError(err));
        throw err;
      } finally {
        setPhase('idle');
      }
    },
    [selectedWorkflowId],
  );

  const openRunDetail = useCallback(
    async (runId: WorkflowRunId): Promise<WorkflowRunDetail> => {
      setPhase('loading');
      setError(null);
      try {
        const detail = await getWorkflowRun(runId);
        setSelectedRunDetail(detail);
        setRuns((prev) =>
          prev.map((item) => (item.id === detail.run.id ? detail.run : item)),
        );
        return detail;
      } catch (err) {
        setError(humanizeApiError(err));
        throw err;
      } finally {
        setPhase('idle');
      }
    },
    [],
  );

  const handleResumeRun = useCallback(
    async (
      runId: WorkflowRunId,
      req: ResumeWorkflowRequest,
    ): Promise<WorkflowRunDetail> => {
      setPhase('resuming');
      setError(null);
      setNotice(null);
      try {
        const detail = await resumeWorkflowRun(runId, req);
        setSelectedRunDetail(detail);
        setRuns((prev) =>
          prev.map((item) => (item.id === detail.run.id ? detail.run : item)),
        );
        setNotice(
          req.approved === false
            ? '已拒绝该审批节点，工作流已终止。'
            : '已从断点恢复工作流执行。',
        );
        return detail;
      } catch (err) {
        setError(humanizeApiError(err));
        throw err;
      } finally {
        setPhase('idle');
      }
    },
    [],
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
    refresh,
  };
}
