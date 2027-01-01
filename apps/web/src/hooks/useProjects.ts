import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { humanizeApiError } from '../api/client';
import {
  batchTransitionTasks,
  createMilestone,
  createProject,
  createTask,
  deleteMilestone,
  deleteProject,
  deleteTask,
  getProjectDetail,
  listProjects,
  transitionTask,
  updateMilestone,
  updateProject,
  updateTask,
} from '../api/projects';
import type {
  BatchTransitionTasksRequest,
  BatchTransitionTasksResponse,
  CreateMilestoneRequest,
  CreateProjectRequest,
  CreateTaskRequest,
  MilestoneId,
  MilestoneSummary,
  ProjectDetail,
  ProjectId,
  ProjectSummary,
  SpaceId,
  TaskId,
  TaskPriority,
  TaskStatus,
  TaskSummary,
  TransitionTaskRequest,
  UpdateMilestoneRequest,
  UpdateProjectRequest,
  UpdateTaskRequest,
} from '../api/types';
import { useAppRealtime } from '../state/app-store';

export type ProjectsViewMode = 'list' | 'board';
export type ProjectsSortKey = 'position' | 'priority' | 'due_at' | 'updated_at';
export type ProjectsPhase =
  | 'idle'
  | 'loading_projects'
  | 'loading_detail'
  | 'saving'
  | 'transitioning';

export const ALLOWED_TRANSITIONS: Record<TaskStatus, readonly TaskStatus[]> = {
  backlog: ['todo', 'in_progress', 'cancelled'],
  todo: ['backlog', 'in_progress', 'cancelled'],
  in_progress: ['todo', 'in_review', 'done', 'cancelled'],
  in_review: ['in_progress', 'done', 'cancelled'],
  done: ['in_progress'],
  cancelled: ['backlog', 'todo'],
};

export const BOARD_STATUS_COLUMNS: readonly TaskStatus[] = [
  'backlog',
  'todo',
  'in_progress',
  'in_review',
  'done',
];

const PRIORITY_RANK: Record<TaskPriority, number> = {
  urgent: 4,
  high: 3,
  medium: 2,
  low: 1,
};

function sortTasks(
  tasks: TaskSummary[],
  sortBy: ProjectsSortKey,
): TaskSummary[] {
  return tasks.slice().sort((a, b) => {
    switch (sortBy) {
      case 'priority': {
        const diff = PRIORITY_RANK[b.priority] - PRIORITY_RANK[a.priority];
        return diff !== 0 ? diff : a.sequence_no - b.sequence_no;
      }
      case 'due_at': {
        const aDue = a.due_at ? Date.parse(a.due_at) : Number.POSITIVE_INFINITY;
        const bDue = b.due_at ? Date.parse(b.due_at) : Number.POSITIVE_INFINITY;
        if (aDue !== bDue) return aDue - bDue;
        return a.sequence_no - b.sequence_no;
      }
      case 'updated_at': {
        const diff = Date.parse(b.updated_at) - Date.parse(a.updated_at);
        return diff !== 0 ? diff : a.sequence_no - b.sequence_no;
      }
      case 'position':
      default: {
        const diff = a.position - b.position;
        return diff !== 0 ? diff : a.sequence_no - b.sequence_no;
      }
    }
  });
}

export function useProjects(spaceId: SpaceId | null) {
  const { resyncEpoch } = useAppRealtime();
  const [projects, setProjects] = useState<ProjectSummary[]>([]);
  const [selectedProjectId, setSelectedProjectId] =
    useState<ProjectId | null>(null);
  const [projectDetail, setProjectDetail] = useState<ProjectDetail | null>(
    null,
  );
  const [viewMode, setViewMode] = useState<ProjectsViewMode>('list');
  const [milestoneFilter, setMilestoneFilter] = useState<MilestoneId | 'all'>(
    'all',
  );
  const [priorityFilter, setPriorityFilter] = useState<TaskPriority | 'all'>(
    'all',
  );
  const [sortBy, setSortBy] = useState<ProjectsSortKey>('position');
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [phase, setPhase] = useState<ProjectsPhase>('idle');
  const [error, setError] = useState<string | null>(null);

  // Reset filters and selection when space changes.
  useEffect(() => {
    setSelectedProjectId(null);
    setProjectDetail(null);
    setMilestoneFilter('all');
    setPriorityFilter('all');
    setSearchQuery('');
  }, [spaceId]);

  const loadProjects = useCallback(
    async (signal?: AbortSignal): Promise<ProjectSummary[]> => {
      if (!spaceId) {
        setProjects([]);
        setSelectedProjectId(null);
        setProjectDetail(null);
        return [];
      }

      setPhase('loading_projects');
      setError(null);
      try {
        const list = await listProjects({ spaceId }, signal);
        if (signal?.aborted) return [];
        setProjects(list);
        setSelectedProjectId((prev) => {
          if (prev && list.some((p) => p.id === prev)) {
            return prev;
          }
          return list[0]?.id ?? null;
        });
        if (list.length === 0) {
          setProjectDetail(null);
        }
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

  const loadDetail = useCallback(
    async (projectId: ProjectId, signal?: AbortSignal): Promise<void> => {
      setPhase('loading_detail');
      setError(null);
      try {
        const detail = await getProjectDetail(projectId, signal);
        if (signal?.aborted) return;
        setProjectDetail(detail);
        setProjects((prev) =>
          prev.map((item) =>
            item.id === detail.project.id ? detail.project : item,
          ),
        );
      } catch (err) {
        if (signal?.aborted) return;
        setError(humanizeApiError(err));
      } finally {
        if (!signal?.aborted) {
          setPhase('idle');
        }
      }
    },
    [],
  );

  useEffect(() => {
    const controller = new AbortController();
    void loadProjects(controller.signal);
    return () => controller.abort();
  }, [loadProjects]);

  useEffect(() => {
    if (!selectedProjectId) {
      setProjectDetail(null);
      return;
    }
    setMilestoneFilter('all');
    const controller = new AbortController();
    void loadDetail(selectedProjectId, controller.signal);
    return () => controller.abort();
  }, [loadDetail, selectedProjectId]);

  const lastResyncEpochRef = useRef(resyncEpoch);
  useEffect(() => {
    if (resyncEpoch === 0 || resyncEpoch === lastResyncEpochRef.current) {
      return;
    }
    lastResyncEpochRef.current = resyncEpoch;
    const controller = new AbortController();
    void loadProjects(controller.signal);
    if (selectedProjectId) {
      void loadDetail(selectedProjectId, controller.signal);
    }
    return () => controller.abort();
  }, [loadDetail, loadProjects, resyncEpoch, selectedProjectId]);

  const refresh = useCallback(async () => {
    const list = await loadProjects();
    const targetId =
      selectedProjectId && list.some((p) => p.id === selectedProjectId)
        ? selectedProjectId
        : (list[0]?.id ?? null);
    if (targetId) {
      await loadDetail(targetId);
    }
  }, [loadDetail, loadProjects, selectedProjectId]);

  const handleCreateProject = useCallback(
    async (req: CreateProjectRequest): Promise<ProjectSummary> => {
      setPhase('saving');
      setError(null);
      try {
        const created = await createProject(req);
        setProjects((prev) => [created, ...prev]);
        setSelectedProjectId(created.id);
        await loadDetail(created.id);
        return created;
      } catch (err) {
        setError(humanizeApiError(err));
        throw err;
      } finally {
        setPhase('idle');
      }
    },
    [loadDetail],
  );

  const handleUpdateProject = useCallback(
    async (
      projectId: ProjectId,
      req: UpdateProjectRequest,
    ): Promise<ProjectSummary> => {
      setPhase('saving');
      setError(null);
      try {
        const updated = await updateProject(projectId, req);
        setProjects((prev) =>
          prev.map((item) => (item.id === updated.id ? updated : item)),
        );
        if (selectedProjectId === projectId) {
          await loadDetail(projectId);
        }
        return updated;
      } catch (err) {
        setError(humanizeApiError(err));
        throw err;
      } finally {
        setPhase('idle');
      }
    },
    [loadDetail, selectedProjectId],
  );

  const handleDeleteProject = useCallback(
    async (projectId: ProjectId): Promise<void> => {
      setPhase('saving');
      setError(null);
      try {
        await deleteProject(projectId);
        await loadProjects();
      } catch (err) {
        setError(humanizeApiError(err));
        throw err;
      } finally {
        setPhase('idle');
      }
    },
    [loadProjects],
  );

  const handleCreateMilestone = useCallback(
    async (
      projectId: ProjectId,
      req: CreateMilestoneRequest,
    ): Promise<MilestoneSummary> => {
      setPhase('saving');
      setError(null);
      try {
        const created = await createMilestone(projectId, req);
        await loadDetail(projectId);
        return created;
      } catch (err) {
        setError(humanizeApiError(err));
        throw err;
      } finally {
        setPhase('idle');
      }
    },
    [loadDetail],
  );

  const handleUpdateMilestone = useCallback(
    async (
      projectId: ProjectId,
      milestoneId: MilestoneId,
      req: UpdateMilestoneRequest,
    ): Promise<MilestoneSummary> => {
      setPhase('saving');
      setError(null);
      try {
        const updated = await updateMilestone(projectId, milestoneId, req);
        await loadDetail(projectId);
        return updated;
      } catch (err) {
        setError(humanizeApiError(err));
        throw err;
      } finally {
        setPhase('idle');
      }
    },
    [loadDetail],
  );

  const handleDeleteMilestone = useCallback(
    async (projectId: ProjectId, milestoneId: MilestoneId): Promise<void> => {
      setPhase('saving');
      setError(null);
      try {
        await deleteMilestone(projectId, milestoneId);
        if (milestoneFilter === milestoneId) {
          setMilestoneFilter('all');
        }
        await loadDetail(projectId);
      } catch (err) {
        setError(humanizeApiError(err));
        throw err;
      } finally {
        setPhase('idle');
      }
    },
    [loadDetail, milestoneFilter],
  );

  const handleCreateTask = useCallback(
    async (
      projectId: ProjectId,
      req: CreateTaskRequest,
    ): Promise<TaskSummary> => {
      setPhase('saving');
      setError(null);
      try {
        const created = await createTask(projectId, req);
        await loadDetail(projectId);
        return created;
      } catch (err) {
        setError(humanizeApiError(err));
        throw err;
      } finally {
        setPhase('idle');
      }
    },
    [loadDetail],
  );

  const handleUpdateTask = useCallback(
    async (
      projectId: ProjectId,
      taskId: TaskId,
      req: UpdateTaskRequest,
    ): Promise<TaskSummary> => {
      setPhase('saving');
      setError(null);
      try {
        const updated = await updateTask(projectId, taskId, req);
        await loadDetail(projectId);
        return updated;
      } catch (err) {
        setError(humanizeApiError(err));
        throw err;
      } finally {
        setPhase('idle');
      }
    },
    [loadDetail],
  );

  const handleTransitionTask = useCallback(
    async (
      projectId: ProjectId,
      taskId: TaskId,
      req: TransitionTaskRequest,
    ): Promise<TaskSummary> => {
      setPhase('transitioning');
      setError(null);
      try {
        const updated = await transitionTask(projectId, taskId, req);
        await loadDetail(projectId);
        return updated;
      } catch (err) {
        setError(humanizeApiError(err));
        throw err;
      } finally {
        setPhase('idle');
      }
    },
    [loadDetail],
  );

  const handleBatchTransitionTasks = useCallback(
    async (
      projectId: ProjectId,
      req: BatchTransitionTasksRequest,
    ): Promise<BatchTransitionTasksResponse> => {
      setPhase('transitioning');
      setError(null);
      try {
        const res = await batchTransitionTasks(projectId, req);
        await loadDetail(projectId);
        return res;
      } catch (err) {
        setError(humanizeApiError(err));
        throw err;
      } finally {
        setPhase('idle');
      }
    },
    [loadDetail],
  );

  const handleDeleteTask = useCallback(
    async (projectId: ProjectId, taskId: TaskId): Promise<void> => {
      setPhase('saving');
      setError(null);
      try {
        await deleteTask(projectId, taskId);
        await loadDetail(projectId);
      } catch (err) {
        setError(humanizeApiError(err));
        throw err;
      } finally {
        setPhase('idle');
      }
    },
    [loadDetail],
  );

  const activeProject = useMemo<ProjectSummary | null>(() => {
    if (projectDetail && projectDetail.project.id === selectedProjectId) {
      return projectDetail.project;
    }
    return projects.find((p) => p.id === selectedProjectId) ?? null;
  }, [projectDetail, projects, selectedProjectId]);

  const milestones = useMemo<MilestoneSummary[]>(
    () => projectDetail?.milestones ?? [],
    [projectDetail],
  );

  const milestonesById = useMemo(() => {
    const map = new Map<MilestoneId, MilestoneSummary>();
    for (const ms of milestones) {
      map.set(ms.id, ms);
    }
    return map;
  }, [milestones]);

  const allTasks = useMemo<TaskSummary[]>(
    () => projectDetail?.tasks ?? [],
    [projectDetail],
  );

  const tasksById = useMemo(() => {
    const map = new Map<TaskId, TaskSummary>();
    for (const task of allTasks) {
      map.set(task.id, task);
    }
    return map;
  }, [allTasks]);

  const filteredTasks = useMemo<TaskSummary[]>(() => {
    const q = searchQuery.trim().toLowerCase();
    const projectKey = activeProject?.key.toLowerCase() ?? '';
    const matched = allTasks.filter((task) => {
      if (milestoneFilter !== 'all' && task.milestone_id !== milestoneFilter) {
        return false;
      }
      if (priorityFilter !== 'all' && task.priority !== priorityFilter) {
        return false;
      }
      if (q) {
        const keyText = projectKey
          ? `${projectKey}-${task.sequence_no}`
          : String(task.sequence_no);
        const haystack = [
          keyText,
          task.title,
          task.description,
          task.assignee_name ?? '',
          ...task.labels,
        ]
          .join(' ')
          .toLowerCase();
        if (!haystack.includes(q)) {
          return false;
        }
      }
      return true;
    });
    return sortTasks(matched, sortBy);
  }, [
    activeProject?.key,
    allTasks,
    milestoneFilter,
    priorityFilter,
    searchQuery,
    sortBy,
  ]);

  const tasksByStatus = useMemo<Record<TaskStatus, TaskSummary[]>>(() => {
    const grouped: Record<TaskStatus, TaskSummary[]> = {
      backlog: [],
      todo: [],
      in_progress: [],
      in_review: [],
      done: [],
      cancelled: [],
    };
    for (const task of filteredTasks) {
      grouped[task.status].push(task);
    }
    return grouped;
  }, [filteredTasks]);

  return {
    projects,
    selectedProjectId,
    setSelectedProjectId,
    activeProject,
    milestones,
    milestonesById,
    allTasks,
    tasksById,
    filteredTasks,
    tasksByStatus,
    viewMode,
    setViewMode,
    milestoneFilter,
    setMilestoneFilter,
    priorityFilter,
    setPriorityFilter,
    sortBy,
    setSortBy,
    searchQuery,
    setSearchQuery,
    phase,
    error,
    clearError: () => setError(null),
    refresh,
    createProject: handleCreateProject,
    updateProject: handleUpdateProject,
    deleteProject: handleDeleteProject,
    createMilestone: handleCreateMilestone,
    updateMilestone: handleUpdateMilestone,
    deleteMilestone: handleDeleteMilestone,
    createTask: handleCreateTask,
    updateTask: handleUpdateTask,
    transitionTask: handleTransitionTask,
    batchTransitionTasks: handleBatchTransitionTasks,
    deleteTask: handleDeleteTask,
  };
}
