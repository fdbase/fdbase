import { apiFetch } from './client';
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
  ProjectStatus,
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
} from './types';

function buildQuery(
  params: Record<string, string | undefined | null>,
): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null && value !== '') {
      search.set(key, value);
    }
  }
  const qs = search.toString();
  return qs ? `?${qs}` : '';
}

export interface ListProjectsParams {
  spaceId?: SpaceId;
  status?: ProjectStatus;
}

export function listProjects(
  params: ListProjectsParams = {},
  signal?: AbortSignal,
): Promise<ProjectSummary[]> {
  const qs = buildQuery({
    space_id: params.spaceId,
    status: params.status,
  });
  return apiFetch<ProjectSummary[]>(`/api/v1/projects${qs}`, {
    method: 'GET',
    signal,
  });
}

export function createProject(
  req: CreateProjectRequest,
  signal?: AbortSignal,
): Promise<ProjectSummary> {
  return apiFetch<ProjectSummary>('/api/v1/projects', {
    method: 'POST',
    body: JSON.stringify(req),
    signal,
  });
}

export function getProjectDetail(
  projectId: ProjectId,
  signal?: AbortSignal,
): Promise<ProjectDetail> {
  return apiFetch<ProjectDetail>(
    `/api/v1/projects/${encodeURIComponent(projectId)}`,
    {
      method: 'GET',
      signal,
    },
  );
}

export function updateProject(
  projectId: ProjectId,
  req: UpdateProjectRequest,
  signal?: AbortSignal,
): Promise<ProjectSummary> {
  return apiFetch<ProjectSummary>(
    `/api/v1/projects/${encodeURIComponent(projectId)}`,
    {
      method: 'PATCH',
      body: JSON.stringify(req),
      signal,
    },
  );
}

export function deleteProject(
  projectId: ProjectId,
  signal?: AbortSignal,
): Promise<void> {
  return apiFetch<void>(`/api/v1/projects/${encodeURIComponent(projectId)}`, {
    method: 'DELETE',
    signal,
  });
}

export function createMilestone(
  projectId: ProjectId,
  req: CreateMilestoneRequest,
  signal?: AbortSignal,
): Promise<MilestoneSummary> {
  return apiFetch<MilestoneSummary>(
    `/api/v1/projects/${encodeURIComponent(projectId)}/milestones`,
    {
      method: 'POST',
      body: JSON.stringify(req),
      signal,
    },
  );
}

export function updateMilestone(
  projectId: ProjectId,
  milestoneId: MilestoneId,
  req: UpdateMilestoneRequest,
  signal?: AbortSignal,
): Promise<MilestoneSummary> {
  return apiFetch<MilestoneSummary>(
    `/api/v1/projects/${encodeURIComponent(projectId)}/milestones/${encodeURIComponent(milestoneId)}`,
    {
      method: 'PATCH',
      body: JSON.stringify(req),
      signal,
    },
  );
}

export function deleteMilestone(
  projectId: ProjectId,
  milestoneId: MilestoneId,
  signal?: AbortSignal,
): Promise<void> {
  return apiFetch<void>(
    `/api/v1/projects/${encodeURIComponent(projectId)}/milestones/${encodeURIComponent(milestoneId)}`,
    {
      method: 'DELETE',
      signal,
    },
  );
}

export interface ListTasksParams {
  milestoneId?: MilestoneId;
  status?: TaskStatus;
  priority?: TaskPriority;
  assigneeName?: string;
  q?: string;
}

export function listTasks(
  projectId: ProjectId,
  params: ListTasksParams = {},
  signal?: AbortSignal,
): Promise<TaskSummary[]> {
  const qs = buildQuery({
    milestone_id: params.milestoneId,
    status: params.status,
    priority: params.priority,
    assignee_name: params.assigneeName,
    q: params.q,
  });
  return apiFetch<TaskSummary[]>(
    `/api/v1/projects/${encodeURIComponent(projectId)}/tasks${qs}`,
    {
      method: 'GET',
      signal,
    },
  );
}

export function createTask(
  projectId: ProjectId,
  req: CreateTaskRequest,
  signal?: AbortSignal,
): Promise<TaskSummary> {
  return apiFetch<TaskSummary>(
    `/api/v1/projects/${encodeURIComponent(projectId)}/tasks`,
    {
      method: 'POST',
      body: JSON.stringify(req),
      signal,
    },
  );
}

export function updateTask(
  projectId: ProjectId,
  taskId: TaskId,
  req: UpdateTaskRequest,
  signal?: AbortSignal,
): Promise<TaskSummary> {
  return apiFetch<TaskSummary>(
    `/api/v1/projects/${encodeURIComponent(projectId)}/tasks/${encodeURIComponent(taskId)}`,
    {
      method: 'PATCH',
      body: JSON.stringify(req),
      signal,
    },
  );
}

export function transitionTask(
  projectId: ProjectId,
  taskId: TaskId,
  req: TransitionTaskRequest,
  signal?: AbortSignal,
): Promise<TaskSummary> {
  return apiFetch<TaskSummary>(
    `/api/v1/projects/${encodeURIComponent(projectId)}/tasks/${encodeURIComponent(taskId)}/transition`,
    {
      method: 'POST',
      body: JSON.stringify(req),
      signal,
    },
  );
}

export function batchTransitionTasks(
  projectId: ProjectId,
  req: BatchTransitionTasksRequest,
  signal?: AbortSignal,
): Promise<BatchTransitionTasksResponse> {
  return apiFetch<BatchTransitionTasksResponse>(
    `/api/v1/projects/${encodeURIComponent(projectId)}/tasks/batch-transition`,
    {
      method: 'POST',
      body: JSON.stringify(req),
      signal,
    },
  );
}

export function deleteTask(
  projectId: ProjectId,
  taskId: TaskId,
  signal?: AbortSignal,
): Promise<void> {
  return apiFetch<void>(
    `/api/v1/projects/${encodeURIComponent(projectId)}/tasks/${encodeURIComponent(taskId)}`,
    {
      method: 'DELETE',
      signal,
    },
  );
}
