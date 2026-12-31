import { useMemo, useState, type KeyboardEvent } from 'react';
import {
  ArrowRight,
  Calendar,
  ChevronRight,
  Flag,
  FolderKanban,
  FolderPlus,
  LayoutGrid,
  Link2,
  List,
  Plus,
  Search,
  Trash2,
  User,
  X,
} from 'lucide-react';
import type {
  MilestoneId,
  TaskId,
  TaskPriority,
  TaskStatus,
  TaskSummary,
} from '../api/types';
import {
  ALLOWED_TRANSITIONS,
  BOARD_STATUS_COLUMNS,
  useProjects,
  type ProjectsSortKey,
} from '../hooks/useProjects';
import {
  ActionMenu,
  ActionMenuItem,
  ActionTooltip,
  ModalDialog,
  PageFrame,
  Select,
  Sheet,
} from '../primitives';
import { useAppState } from '../state/app-store';
import './projects.css';

const STATUS_LABELS: Record<TaskStatus, string> = {
  backlog: '待规划',
  todo: '待开始',
  in_progress: '进行中',
  in_review: '待验收',
  done: '已完成',
  cancelled: '已取消',
};

const PRIORITY_LABELS: Record<TaskPriority, string> = {
  low: '低',
  medium: '中',
  high: '高',
  urgent: '紧急',
};

const PRIORITY_FILTER_OPTIONS = [
  { value: 'all', label: '全部优先级' },
  { value: 'urgent', label: '紧急' },
  { value: 'high', label: '高' },
  { value: 'medium', label: '中' },
  { value: 'low', label: '低' },
];

const PRIORITY_FORM_OPTIONS = [
  { value: 'low', label: '低' },
  { value: 'medium', label: '中' },
  { value: 'high', label: '高' },
  { value: 'urgent', label: '紧急' },
];

const INITIAL_STATUS_OPTIONS = [
  { value: 'backlog', label: '待规划' },
  { value: 'todo', label: '待开始' },
  { value: 'in_progress', label: '进行中' },
];

const SORT_OPTIONS = [
  { value: 'position', label: '按位置' },
  { value: 'priority', label: '按优先级' },
  { value: 'due_at', label: '按截止时间' },
  { value: 'updated_at', label: '按最近更新' },
];

type ProjectsModalState =
  | { kind: 'none' }
  | {
      kind: 'create_project';
      name: string;
      key: string;
      leadName: string;
      description: string;
    }
  | {
      kind: 'create_milestone';
      title: string;
      dueDate: string;
      description: string;
    }
  | {
      kind: 'create_task';
      title: string;
      milestoneId: string;
      status: TaskStatus;
      priority: TaskPriority;
      assigneeName: string;
      dueDate: string;
      labelsText: string;
      linkedUrisText: string;
      description: string;
    }
  | {
      kind: 'delete_task';
      taskId: TaskId;
      taskTitle: string;
    };

interface TaskDrawerDraft {
  taskId: TaskId;
  title: string;
  description: string;
  priority: TaskPriority;
  assigneeName: string;
  dueDate: string;
  milestoneId: string;
  labelsText: string;
  linkedUrisText: string;
}

function isImeComposing(event: KeyboardEvent): boolean {
  return event.nativeEvent.isComposing || event.keyCode === 229;
}

function formatDateShort(iso: string | null | undefined): string {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function toDateInputValue(iso: string | null | undefined): string {
  return formatDateShort(iso);
}

function dateInputToIso(dateValue: string): string | null {
  const trimmed = dateValue.trim();
  if (!trimmed) return null;
  const parsed = new Date(`${trimmed}T00:00:00.000Z`);
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
}

function parseCommaList(raw: string): string[] {
  return raw
    .split(/[,，]/)
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

function parseLineList(raw: string): string[] {
  return raw
    .split(/\r?\n/)
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

function formatTaskKey(
  projectKey: string | undefined,
  sequenceNo: number,
): string {
  return projectKey ? `${projectKey}-${sequenceNo}` : `#${sequenceNo}`;
}

function buildDrawerDraft(task: TaskSummary): TaskDrawerDraft {
  return {
    taskId: task.id,
    title: task.title,
    description: task.description,
    priority: task.priority,
    assigneeName: task.assignee_name ?? '',
    dueDate: toDateInputValue(task.due_at),
    milestoneId: task.milestone_id ?? '',
    labelsText: task.labels.join(', '),
    linkedUrisText: task.linked_uris.join('\n'),
  };
}

export function ProjectsView() {
  const { spaces, activeSpaceId, setActiveSpaceId } = useAppState();
  const {
    projects,
    selectedProjectId,
    setSelectedProjectId,
    activeProject,
    milestones,
    milestonesById,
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
    clearError,
    createProject,
    createMilestone,
    createTask,
    updateTask,
    transitionTask,
    deleteTask,
  } = useProjects(activeSpaceId);

  const [modal, setModal] = useState<ProjectsModalState>({ kind: 'none' });
  const [drawerDraft, setDrawerDraft] = useState<TaskDrawerDraft | null>(null);

  const selectedTask = drawerDraft
    ? (tasksById.get(drawerDraft.taskId) ?? null)
    : null;

  const spaceOptions = useMemo(
    () => spaces.map((s) => ({ value: s.id, label: s.name })),
    [spaces],
  );

  const projectOptions = useMemo(
    () => projects.map((p) => ({ value: p.id, label: `${p.key} · ${p.name}` })),
    [projects],
  );

  const milestoneFilterOptions = useMemo(
    () => [
      { value: 'all', label: '全部里程碑' },
      ...milestones.map((m) => ({ value: m.id, label: m.title })),
    ],
    [milestones],
  );

  const milestoneFormOptions = useMemo(
    () => [
      { value: '', label: '未关联里程碑' },
      ...milestones.map((m) => ({ value: m.id, label: m.title })),
    ],
    [milestones],
  );

  const busy = phase !== 'idle';

  const openCreateProjectModal = () => {
    setModal({
      kind: 'create_project',
      name: '',
      key: '',
      leadName: '',
      description: '',
    });
  };

  const openCreateMilestoneModal = () => {
    if (!activeProject) return;
    setModal({
      kind: 'create_milestone',
      title: '',
      dueDate: '',
      description: '',
    });
  };

  const openCreateTaskModal = (initialStatus: TaskStatus = 'todo') => {
    if (!activeProject) return;
    setModal({
      kind: 'create_task',
      title: '',
      milestoneId: milestoneFilter === 'all' ? '' : milestoneFilter,
      status: initialStatus,
      priority: 'medium',
      assigneeName: '',
      dueDate: '',
      labelsText: '',
      linkedUrisText: '',
      description: '',
    });
  };

  const openTaskDrawer = (task: TaskSummary) => {
    setDrawerDraft(buildDrawerDraft(task));
  };

  const handleEnterSubmit = (
    event: KeyboardEvent<HTMLInputElement>,
    submit: () => void,
  ) => {
    if (isImeComposing(event)) return;
    if (event.key === 'Enter') {
      event.preventDefault();
      submit();
    }
  };

  const handleCreateProjectSubmit = async () => {
    if (modal.kind !== 'create_project' || !activeSpaceId) return;
    const name = modal.name.trim();
    if (!name) return;
    await createProject({
      space_id: activeSpaceId,
      name,
      key: modal.key.trim().toUpperCase() || null,
      lead_name: modal.leadName.trim() || null,
      description: modal.description.trim() || null,
    });
    setModal({ kind: 'none' });
  };

  const handleCreateMilestoneSubmit = async () => {
    if (modal.kind !== 'create_milestone' || !activeProject) return;
    const title = modal.title.trim();
    if (!title) return;
    await createMilestone(activeProject.id, {
      title,
      due_at: dateInputToIso(modal.dueDate),
      description: modal.description.trim() || null,
    });
    setModal({ kind: 'none' });
  };

  const handleCreateTaskSubmit = async () => {
    if (modal.kind !== 'create_task' || !activeProject) return;
    const title = modal.title.trim();
    if (!title) return;
    const labels = parseCommaList(modal.labelsText);
    const linkedUris = parseLineList(modal.linkedUrisText);
    await createTask(activeProject.id, {
      title,
      milestone_id: (modal.milestoneId || null) as MilestoneId | null,
      status: modal.status,
      priority: modal.priority,
      assignee_name: modal.assigneeName.trim() || null,
      due_at: dateInputToIso(modal.dueDate),
      labels: labels.length > 0 ? labels : null,
      linked_uris: linkedUris.length > 0 ? linkedUris : null,
      description: modal.description.trim() || null,
    });
    setModal({ kind: 'none' });
  };

  const handleSaveDrawer = async () => {
    if (!drawerDraft || !activeProject) return;
    const title = drawerDraft.title.trim();
    if (!title) return;
    const updated = await updateTask(activeProject.id, drawerDraft.taskId, {
      title,
      description: drawerDraft.description.trim(),
      priority: drawerDraft.priority,
      assignee_name: drawerDraft.assigneeName.trim() || null,
      due_at: dateInputToIso(drawerDraft.dueDate),
      milestone_id: (drawerDraft.milestoneId || null) as MilestoneId | null,
      labels: parseCommaList(drawerDraft.labelsText),
      linked_uris: parseLineList(drawerDraft.linkedUrisText),
    });
    setDrawerDraft(buildDrawerDraft(updated));
  };

  const handleTransition = async (taskId: TaskId, nextStatus: TaskStatus) => {
    if (!activeProject) return;
    try {
      const updated = await transitionTask(activeProject.id, taskId, {
        status: nextStatus,
      });
      if (drawerDraft && drawerDraft.taskId === taskId) {
        setDrawerDraft(buildDrawerDraft(updated));
      }
    } catch {
      // Error banner is populated by useProjects.
    }
  };

  const handleConfirmDeleteTask = async () => {
    if (modal.kind !== 'delete_task' || !activeProject) return;
    await deleteTask(activeProject.id, modal.taskId);
    if (drawerDraft?.taskId === modal.taskId) {
      setDrawerDraft(null);
    }
    setModal({ kind: 'none' });
  };

  const cancelledTasks = tasksByStatus.cancelled;

  return (
    <PageFrame
      className="proj-page"
      title={
        <div className="proj-toolbar-left">
          {spaceOptions.length > 0 && activeSpaceId ? (
            <Select
              ariaLabel="选择空间"
              className="proj-space-select"
              value={activeSpaceId}
              onChange={(val) => setActiveSpaceId(val)}
              options={spaceOptions}
            />
          ) : null}

          {projectOptions.length > 0 && selectedProjectId ? (
            <Select
              ariaLabel="选择项目"
              className="proj-project-select"
              value={selectedProjectId}
              onChange={(val) => setSelectedProjectId(val)}
              options={projectOptions}
            />
          ) : null}

          <ActionTooltip label="新建项目">
            <button
              type="button"
              className="proj-icon-btn"
              aria-label="新建项目"
              disabled={!activeSpaceId}
              onClick={openCreateProjectModal}
            >
              <FolderPlus size={15} strokeWidth={1.75} />
            </button>
          </ActionTooltip>

          {activeProject ? (
            <span className="proj-progress-summary tabular-nums">
              {activeProject.done_task_count}/{activeProject.task_count} 已完成
            </span>
          ) : null}
        </div>
      }
      actions={
        <div className="proj-toolbar-right">
          {activeProject ? (
            <div className="proj-segmented" role="tablist" aria-label="任务视图">
              <button
                type="button"
                role="tab"
                aria-selected={viewMode === 'list'}
                className={`proj-segmented-btn${viewMode === 'list' ? ' is-active' : ''}`}
                onClick={() => setViewMode('list')}
              >
                <List size={13} strokeWidth={1.75} />
                <span>列表</span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={viewMode === 'board'}
                className={`proj-segmented-btn${viewMode === 'board' ? ' is-active' : ''}`}
                onClick={() => setViewMode('board')}
              >
                <LayoutGrid size={13} strokeWidth={1.75} />
                <span>看板</span>
              </button>
            </div>
          ) : null}

          {activeProject ? (
            <button
              type="button"
              className="proj-btn-primary"
              onClick={() => openCreateTaskModal()}
            >
              <Plus size={15} strokeWidth={2} />
              <span>新建任务</span>
            </button>
          ) : (
            <button
              type="button"
              className="proj-btn-primary"
              disabled={!activeSpaceId}
              onClick={openCreateProjectModal}
            >
              <Plus size={15} strokeWidth={2} />
              <span>新建项目</span>
            </button>
          )}
        </div>
      }
    >
      <div className="proj-content">
        {error ? (
          <div className="proj-banner-error" role="alert">
            <span>{error}</span>
            <button
              type="button"
              className="proj-btn-secondary"
              onClick={clearError}
            >
              关闭
            </button>
          </div>
        ) : null}

        {!activeSpaceId ? (
          <div className="proj-empty-state">
            <FolderKanban size={28} strokeWidth={1.5} />
            <p className="proj-empty-title">请先选择一个工作空间</p>
          </div>
        ) : !activeProject ? (
          <div className="proj-empty-state">
            <FolderKanban size={28} strokeWidth={1.5} />
            <p className="proj-empty-title">当前空间暂无项目</p>
            <p className="proj-empty-desc">
              创建一个项目来组织里程碑、任务状态流转与跨模块 `fdb://` 关联。
            </p>
          </div>
        ) : (
          <>
            {/* Top-aligned Filter, Sort & Search Bar */}
            <div className="proj-filter-bar" aria-label="任务筛选与排序">
              <div className="proj-filter-controls">
                <Select
                  ariaLabel="按里程碑筛选"
                  className="proj-filter-select"
                  value={milestoneFilter}
                  onChange={(val) => setMilestoneFilter(val)}
                  options={milestoneFilterOptions}
                />

                <Select
                  ariaLabel="按优先级筛选"
                  className="proj-filter-select"
                  value={priorityFilter}
                  onChange={(val) =>
                    setPriorityFilter(val as TaskPriority | 'all')
                  }
                  options={PRIORITY_FILTER_OPTIONS}
                />

                <Select
                  ariaLabel="任务排序"
                  className="proj-filter-select"
                  value={sortBy}
                  onChange={(val) => setSortBy(val as ProjectsSortKey)}
                  options={SORT_OPTIONS}
                />
              </div>

              <div className="proj-search-box">
                <Search size={14} strokeWidth={1.75} className="proj-search-icon" />
                <input
                  type="text"
                  className="proj-search-input"
                  aria-label="搜索任务"
                  placeholder="搜索编号、标题、负责人或标签…"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  onKeyDown={(e) => {
                    if (isImeComposing(e)) return;
                    if (e.key === 'Escape' && searchQuery) {
                      e.preventDefault();
                      setSearchQuery('');
                    }
                  }}
                />
                {searchQuery ? (
                  <button
                    type="button"
                    className="proj-search-clear"
                    aria-label="清除搜索"
                    onClick={() => setSearchQuery('')}
                  >
                    <X size={13} strokeWidth={1.75} />
                  </button>
                ) : null}
              </div>
            </div>

            {/* Compact Horizontal Milestone Progress Strip */}
            <div className="proj-milestone-strip" aria-label="里程碑进度">
              <button
                type="button"
                className={`proj-milestone-chip${milestoneFilter === 'all' ? ' is-active' : ''}`}
                onClick={() => setMilestoneFilter('all')}
              >
                <Flag size={12} strokeWidth={1.75} />
                <span className="proj-milestone-title">全部里程碑</span>
                <span className="proj-milestone-count tabular-nums">
                  {activeProject.done_task_count}/{activeProject.task_count}
                </span>
              </button>

              {milestones.map((ms) => {
                const isActive = milestoneFilter === ms.id;
                const dueShort = formatDateShort(ms.due_at);
                return (
                  <button
                    key={ms.id}
                    type="button"
                    className={`proj-milestone-chip${isActive ? ' is-active' : ''}`}
                    onClick={() =>
                      setMilestoneFilter(isActive ? 'all' : ms.id)
                    }
                  >
                    <span className="proj-milestone-title">{ms.title}</span>
                    <span className="proj-milestone-count tabular-nums">
                      {ms.done_task_count}/{ms.task_count}
                    </span>
                    {dueShort ? (
                      <span className="proj-milestone-due tabular-nums">
                        {dueShort}
                      </span>
                    ) : null}
                  </button>
                );
              })}

              <button
                type="button"
                className="proj-milestone-add"
                onClick={openCreateMilestoneModal}
              >
                <Plus size={12} strokeWidth={2} />
                <span>里程碑</span>
              </button>
            </div>

            {/* Dual-Mode Workspace: List or Grouped Kanban Board */}
            {viewMode === 'list' ? (
              <div className="proj-list-wrap">
                {filteredTasks.length === 0 ? (
                  <div className="proj-empty-state">
                    <p className="proj-empty-title">暂无匹配的任务</p>
                    <p className="proj-empty-desc">
                      尝试调整筛选条件，或点击右上角「新建任务」添加第一项任务。
                    </p>
                  </div>
                ) : (
                  <div className="proj-list" role="list">
                    {filteredTasks.map((task) => {
                      const ms = task.milestone_id
                        ? milestonesById.get(task.milestone_id)
                        : undefined;
                      const transitions = ALLOWED_TRANSITIONS[task.status];
                      const dueShort = formatDateShort(task.due_at);

                      return (
                        <div
                          key={task.id}
                          className="proj-list-row"
                          role="listitem"
                        >
                          <button
                            type="button"
                            className="proj-list-main"
                            onClick={() => openTaskDrawer(task)}
                          >
                            <span className="proj-task-key tabular-nums">
                              {formatTaskKey(
                                activeProject.key,
                                task.sequence_no,
                              )}
                            </span>
                            <span
                              className={`proj-status-pill is-${task.status}`}
                            >
                              {STATUS_LABELS[task.status]}
                            </span>
                            <span className="proj-task-title">
                              {task.title}
                            </span>
                          </button>

                          <div className="proj-list-meta">
                            <span
                              className={`proj-priority-badge is-${task.priority}`}
                            >
                              {PRIORITY_LABELS[task.priority]}
                            </span>

                            {task.assignee_name ? (
                              <span className="proj-meta-chip">
                                <User size={11} strokeWidth={1.75} />
                                <span>{task.assignee_name}</span>
                              </span>
                            ) : null}

                            {dueShort ? (
                              <span className="proj-meta-chip tabular-nums">
                                <Calendar size={11} strokeWidth={1.75} />
                                <span>{dueShort}</span>
                              </span>
                            ) : null}

                            {ms ? (
                              <span className="proj-meta-chip">
                                <Flag size={11} strokeWidth={1.75} />
                                <span className="proj-meta-ellipsis">
                                  {ms.title}
                                </span>
                              </span>
                            ) : null}

                            {task.linked_uris.length > 0 ? (
                              <span className="proj-meta-chip tabular-nums">
                                <Link2 size={11} strokeWidth={1.75} />
                                <span>{task.linked_uris.length}</span>
                              </span>
                            ) : null}

                            <ActionMenu
                              trigger={
                                <span className="proj-transition-trigger-inner">
                                  <span>流转</span>
                                  <ChevronRight size={12} strokeWidth={1.75} />
                                </span>
                              }
                              triggerLabel={`流转任务 ${formatTaskKey(activeProject.key, task.sequence_no)}`}
                              triggerClassName="proj-transition-trigger"
                              align="end"
                            >
                              {transitions.map((nextStatus) => (
                                <ActionMenuItem
                                  key={nextStatus}
                                  disabled={busy}
                                  onSelect={() =>
                                    void handleTransition(task.id, nextStatus)
                                  }
                                >
                                  <ArrowRight size={12} strokeWidth={1.75} />
                                  <span>转为「{STATUS_LABELS[nextStatus]}」</span>
                                </ActionMenuItem>
                              ))}
                            </ActionMenu>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            ) : (
              <div className="proj-board-wrap">
                <div className="proj-board">
                  {BOARD_STATUS_COLUMNS.map((colStatus) => {
                    const colTasks = tasksByStatus[colStatus];
                    return (
                      <section
                        key={colStatus}
                        className="proj-board-col"
                        aria-label={STATUS_LABELS[colStatus]}
                      >
                        <header className="proj-board-col-header">
                          <span className="proj-board-col-title">
                            {STATUS_LABELS[colStatus]}
                          </span>
                          <span className="proj-board-col-count tabular-nums">
                            {colTasks.length}
                          </span>
                        </header>

                        <div className="proj-board-col-list">
                          {colTasks.length === 0 ? (
                            <div className="proj-board-empty">暂无任务</div>
                          ) : (
                            colTasks.map((task) => {
                              const transitions =
                                ALLOWED_TRANSITIONS[task.status];
                              const primaryNext = transitions.find(
                                (s) => s !== 'cancelled',
                              );
                              const extraTransitions = transitions.filter(
                                (s) => s !== primaryNext,
                              );
                              const dueShort = formatDateShort(task.due_at);

                              return (
                                <article
                                  key={task.id}
                                  className="proj-board-card"
                                >
                                  <button
                                    type="button"
                                    className="proj-board-card-body"
                                    onClick={() => openTaskDrawer(task)}
                                  >
                                    <div className="proj-board-card-top">
                                      <span className="proj-task-key tabular-nums">
                                        {formatTaskKey(
                                          activeProject.key,
                                          task.sequence_no,
                                        )}
                                      </span>
                                      <span
                                        className={`proj-priority-badge is-${task.priority}`}
                                      >
                                        {PRIORITY_LABELS[task.priority]}
                                      </span>
                                    </div>
                                    <span className="proj-board-card-title">
                                      {task.title}
                                    </span>
                                    <div className="proj-board-card-meta">
                                      {task.assignee_name ? (
                                        <span className="proj-meta-chip">
                                          <User size={11} strokeWidth={1.75} />
                                          <span>{task.assignee_name}</span>
                                        </span>
                                      ) : null}
                                      {dueShort ? (
                                        <span className="proj-meta-chip tabular-nums">
                                          <Calendar
                                            size={11}
                                            strokeWidth={1.75}
                                          />
                                          <span>{dueShort}</span>
                                        </span>
                                      ) : null}
                                      {task.linked_uris.length > 0 ? (
                                        <span className="proj-meta-chip tabular-nums">
                                          <Link2 size={11} strokeWidth={1.75} />
                                          <span>{task.linked_uris.length}</span>
                                        </span>
                                      ) : null}
                                    </div>
                                  </button>

                                  <div className="proj-board-card-actions">
                                    {primaryNext ? (
                                      <button
                                        type="button"
                                        className="proj-card-advance-btn"
                                        disabled={busy}
                                        onClick={() =>
                                          void handleTransition(
                                            task.id,
                                            primaryNext,
                                          )
                                        }
                                      >
                                        <ArrowRight
                                          size={11}
                                          strokeWidth={1.75}
                                        />
                                        <span>
                                          {STATUS_LABELS[primaryNext]}
                                        </span>
                                      </button>
                                    ) : null}

                                    {extraTransitions.length > 0 ? (
                                      <ActionMenu
                                        trigger="更多"
                                        triggerLabel={`更多状态流转 ${formatTaskKey(activeProject.key, task.sequence_no)}`}
                                        triggerClassName="proj-card-more-btn"
                                        align="end"
                                      >
                                        {extraTransitions.map((nextStatus) => (
                                          <ActionMenuItem
                                            key={nextStatus}
                                            disabled={busy}
                                            onSelect={() =>
                                              void handleTransition(
                                                task.id,
                                                nextStatus,
                                              )
                                            }
                                          >
                                            <ArrowRight
                                              size={12}
                                              strokeWidth={1.75}
                                            />
                                            <span>
                                              转为「{STATUS_LABELS[nextStatus]}」
                                            </span>
                                          </ActionMenuItem>
                                        ))}
                                      </ActionMenu>
                                    ) : null}
                                  </div>
                                </article>
                              );
                            })
                          )}
                        </div>
                      </section>
                    );
                  })}
                </div>

                {cancelledTasks.length > 0 ? (
                  <div className="proj-cancelled-bar">
                    <span className="proj-cancelled-label tabular-nums">
                      已取消任务（{cancelledTasks.length}）
                    </span>
                    <div className="proj-cancelled-chips">
                      {cancelledTasks.map((task) => (
                        <button
                          key={task.id}
                          type="button"
                          className="proj-cancelled-chip"
                          onClick={() => openTaskDrawer(task)}
                        >
                          <span className="proj-task-key tabular-nums">
                            {formatTaskKey(
                              activeProject.key,
                              task.sequence_no,
                            )}
                          </span>
                          <span>{task.title}</span>
                        </button>
                      ))}
                    </div>
                  </div>
                ) : null}
              </div>
            )}
          </>
        )}
      </div>

      {/* Task Detail Sheet Drawer */}
      <Sheet
        side="right"
        open={Boolean(drawerDraft && selectedTask)}
        onOpenChange={(open) => {
          if (!open) setDrawerDraft(null);
        }}
        title={
          selectedTask && activeProject ? (
            <span className="proj-sheet-title-row">
              <span className="proj-task-key tabular-nums">
                {formatTaskKey(activeProject.key, selectedTask.sequence_no)}
              </span>
              <span className={`proj-status-pill is-${selectedTask.status}`}>
                {STATUS_LABELS[selectedTask.status]}
              </span>
            </span>
          ) : (
            '任务详情'
          )
        }
        description={
          selectedTask
            ? `创建于 ${formatDateShort(selectedTask.created_at)} · 更新于 ${formatDateShort(selectedTask.updated_at)}`
            : undefined
        }
      >
        {drawerDraft && selectedTask ? (
          <div className="proj-drawer-body">
            {/* Allowed State Transitions */}
            <div className="proj-drawer-section">
              <span className="proj-label">状态流转（仅显示合法目标状态）</span>
              <div className="proj-transition-row">
                {ALLOWED_TRANSITIONS[selectedTask.status].map((nextStatus) => (
                  <button
                    key={nextStatus}
                    type="button"
                    className={`proj-transition-btn${nextStatus === 'cancelled' ? ' is-muted' : ''}`}
                    disabled={busy}
                    onClick={() =>
                      void handleTransition(selectedTask.id, nextStatus)
                    }
                  >
                    <ArrowRight size={12} strokeWidth={1.75} />
                    <span>{STATUS_LABELS[nextStatus]}</span>
                  </button>
                ))}
              </div>
            </div>

            <div className="proj-form">
              <label className="proj-field">
                <span className="proj-label">任务标题</span>
                <input
                  type="text"
                  className="proj-input"
                  value={drawerDraft.title}
                  onChange={(e) =>
                    setDrawerDraft({ ...drawerDraft, title: e.target.value })
                  }
                  onKeyDown={(e) =>
                    handleEnterSubmit(e, () => void handleSaveDrawer())
                  }
                />
              </label>

              <label className="proj-field">
                <span className="proj-label">详细描述</span>
                <textarea
                  className="proj-textarea"
                  placeholder="补充背景、验收标准或执行细节…"
                  value={drawerDraft.description}
                  onChange={(e) =>
                    setDrawerDraft({
                      ...drawerDraft,
                      description: e.target.value,
                    })
                  }
                />
              </label>

              <div className="proj-form-row">
                <label className="proj-field">
                  <span className="proj-label">优先级</span>
                  <Select
                    ariaLabel="任务优先级"
                    value={drawerDraft.priority}
                    onChange={(val) =>
                      setDrawerDraft({
                        ...drawerDraft,
                        priority: val as TaskPriority,
                      })
                    }
                    options={PRIORITY_FORM_OPTIONS}
                  />
                </label>

                <label className="proj-field">
                  <span className="proj-label">所属里程碑</span>
                  <Select
                    ariaLabel="所属里程碑"
                    value={drawerDraft.milestoneId}
                    onChange={(val) =>
                      setDrawerDraft({ ...drawerDraft, milestoneId: val })
                    }
                    options={milestoneFormOptions}
                  />
                </label>
              </div>

              <div className="proj-form-row">
                <label className="proj-field">
                  <span className="proj-label">负责人</span>
                  <input
                    type="text"
                    className="proj-input"
                    placeholder="成员姓名"
                    value={drawerDraft.assigneeName}
                    onChange={(e) =>
                      setDrawerDraft({
                        ...drawerDraft,
                        assigneeName: e.target.value,
                      })
                    }
                  />
                </label>

                <label className="proj-field">
                  <span className="proj-label">截止日期</span>
                  <input
                    type="date"
                    className="proj-input tabular-nums"
                    value={drawerDraft.dueDate}
                    onChange={(e) =>
                      setDrawerDraft({
                        ...drawerDraft,
                        dueDate: e.target.value,
                      })
                    }
                  />
                </label>
              </div>

              <label className="proj-field">
                <span className="proj-label">标签（逗号分隔）</span>
                <input
                  type="text"
                  className="proj-input"
                  placeholder="例如：frontend, t31, release"
                  value={drawerDraft.labelsText}
                  onChange={(e) =>
                    setDrawerDraft({
                      ...drawerDraft,
                      labelsText: e.target.value,
                    })
                  }
                />
              </label>

              <label className="proj-field">
                <span className="proj-label">关联资源 URI（每行一个 `fdb://`）</span>
                <textarea
                  className="proj-textarea proj-textarea-mono"
                  placeholder="fdb://kb/doc-id&#10;fdb://meetings/meeting-id"
                  value={drawerDraft.linkedUrisText}
                  onChange={(e) =>
                    setDrawerDraft({
                      ...drawerDraft,
                      linkedUrisText: e.target.value,
                    })
                  }
                />
              </label>

              <div className="proj-drawer-footer">
                <button
                  type="button"
                  className="proj-btn-secondary"
                  disabled={busy}
                  onClick={() =>
                    setModal({
                      kind: 'delete_task',
                      taskId: selectedTask.id,
                      taskTitle: selectedTask.title,
                    })
                  }
                >
                  <Trash2 size={14} strokeWidth={1.75} />
                  <span>删除任务</span>
                </button>

                <button
                  type="button"
                  className="proj-btn-primary"
                  disabled={busy || !drawerDraft.title.trim()}
                  onClick={() => void handleSaveDrawer()}
                >
                  {phase === 'saving' ? '保存中…' : '保存更改'}
                </button>
              </div>
            </div>
          </div>
        ) : null}
      </Sheet>

      {/* Create Project Dialog */}
      <ModalDialog
        open={modal.kind === 'create_project'}
        onOpenChange={(open) => {
          if (!open) setModal({ kind: 'none' });
        }}
        title="新建项目"
        description="在当前工作空间创建项目以管理里程碑与任务。"
        footer={
          modal.kind === 'create_project' ? (
            <div className="proj-dialog-footer-actions">
              <button
                type="button"
                className="proj-btn-secondary"
                onClick={() => setModal({ kind: 'none' })}
              >
                取消
              </button>
              <button
                type="button"
                className="proj-btn-primary"
                disabled={busy || !modal.name.trim()}
                onClick={() => void handleCreateProjectSubmit()}
              >
                {phase === 'saving' ? '创建中…' : '创建项目'}
              </button>
            </div>
          ) : null
        }
      >
        {modal.kind === 'create_project' ? (
          <div className="proj-form">
            <label className="proj-field">
              <span className="proj-label">项目名称</span>
              <input
                type="text"
                className="proj-input"
                placeholder="例如：FDBase 2.0 交付"
                value={modal.name}
                onChange={(e) => setModal({ ...modal, name: e.target.value })}
                onKeyDown={(e) =>
                  handleEnterSubmit(e, () => void handleCreateProjectSubmit())
                }
              />
            </label>

            <div className="proj-form-row">
              <label className="proj-field">
                <span className="proj-label">项目代号（可选）</span>
                <input
                  type="text"
                  className="proj-input"
                  placeholder="例如：FDB"
                  value={modal.key}
                  onChange={(e) => setModal({ ...modal, key: e.target.value })}
                />
              </label>

              <label className="proj-field">
                <span className="proj-label">负责人（可选）</span>
                <input
                  type="text"
                  className="proj-input"
                  placeholder="项目负责人"
                  value={modal.leadName}
                  onChange={(e) =>
                    setModal({ ...modal, leadName: e.target.value })
                  }
                />
              </label>
            </div>

            <label className="proj-field">
              <span className="proj-label">项目简介</span>
              <textarea
                className="proj-textarea"
                placeholder="项目目标、范围或关键交付物"
                value={modal.description}
                onChange={(e) =>
                  setModal({ ...modal, description: e.target.value })
                }
              />
            </label>
          </div>
        ) : null}
      </ModalDialog>

      {/* Create Milestone Dialog */}
      <ModalDialog
        open={modal.kind === 'create_milestone'}
        onOpenChange={(open) => {
          if (!open) setModal({ kind: 'none' });
        }}
        title="新建里程碑"
        description={
          activeProject ? `添加到项目「${activeProject.name}」` : undefined
        }
        footer={
          modal.kind === 'create_milestone' ? (
            <div className="proj-dialog-footer-actions">
              <button
                type="button"
                className="proj-btn-secondary"
                onClick={() => setModal({ kind: 'none' })}
              >
                取消
              </button>
              <button
                type="button"
                className="proj-btn-primary"
                disabled={busy || !modal.title.trim()}
                onClick={() => void handleCreateMilestoneSubmit()}
              >
                {phase === 'saving' ? '创建中…' : '创建里程碑'}
              </button>
            </div>
          ) : null
        }
      >
        {modal.kind === 'create_milestone' ? (
          <div className="proj-form">
            <label className="proj-field">
              <span className="proj-label">里程碑标题</span>
              <input
                type="text"
                className="proj-input"
                placeholder="例如：M1 核心后端封版"
                value={modal.title}
                onChange={(e) => setModal({ ...modal, title: e.target.value })}
                onKeyDown={(e) =>
                  handleEnterSubmit(e, () => void handleCreateMilestoneSubmit())
                }
              />
            </label>

            <label className="proj-field">
              <span className="proj-label">截止日期（可选）</span>
              <input
                type="date"
                className="proj-input tabular-nums"
                value={modal.dueDate}
                onChange={(e) =>
                  setModal({ ...modal, dueDate: e.target.value })
                }
              />
            </label>

            <label className="proj-field">
              <span className="proj-label">说明</span>
              <textarea
                className="proj-textarea"
                placeholder="里程碑验收标准与范围"
                value={modal.description}
                onChange={(e) =>
                  setModal({ ...modal, description: e.target.value })
                }
              />
            </label>
          </div>
        ) : null}
      </ModalDialog>

      {/* Create Task Dialog */}
      <ModalDialog
        open={modal.kind === 'create_task'}
        onOpenChange={(open) => {
          if (!open) setModal({ kind: 'none' });
        }}
        title="新建任务"
        description={
          activeProject ? `添加到项目「${activeProject.name}」` : undefined
        }
        footer={
          modal.kind === 'create_task' ? (
            <div className="proj-dialog-footer-actions">
              <button
                type="button"
                className="proj-btn-secondary"
                onClick={() => setModal({ kind: 'none' })}
              >
                取消
              </button>
              <button
                type="button"
                className="proj-btn-primary"
                disabled={busy || !modal.title.trim()}
                onClick={() => void handleCreateTaskSubmit()}
              >
                {phase === 'saving' ? '创建中…' : '创建任务'}
              </button>
            </div>
          ) : null
        }
      >
        {modal.kind === 'create_task' ? (
          <div className="proj-form">
            <label className="proj-field">
              <span className="proj-label">任务标题</span>
              <input
                type="text"
                className="proj-input"
                placeholder="例如：实现项目看板视图"
                value={modal.title}
                onChange={(e) => setModal({ ...modal, title: e.target.value })}
                onKeyDown={(e) =>
                  handleEnterSubmit(e, () => void handleCreateTaskSubmit())
                }
              />
            </label>

            <div className="proj-form-row">
              <label className="proj-field">
                <span className="proj-label">初始状态</span>
                <Select
                  ariaLabel="初始状态"
                  value={modal.status}
                  onChange={(val) =>
                    setModal({ ...modal, status: val as TaskStatus })
                  }
                  options={INITIAL_STATUS_OPTIONS}
                />
              </label>

              <label className="proj-field">
                <span className="proj-label">优先级</span>
                <Select
                  ariaLabel="任务优先级"
                  value={modal.priority}
                  onChange={(val) =>
                    setModal({ ...modal, priority: val as TaskPriority })
                  }
                  options={PRIORITY_FORM_OPTIONS}
                />
              </label>
            </div>

            <div className="proj-form-row">
              <label className="proj-field">
                <span className="proj-label">所属里程碑</span>
                <Select
                  ariaLabel="所属里程碑"
                  value={modal.milestoneId}
                  onChange={(val) => setModal({ ...modal, milestoneId: val })}
                  options={milestoneFormOptions}
                />
              </label>

              <label className="proj-field">
                <span className="proj-label">截止日期（可选）</span>
                <input
                  type="date"
                  className="proj-input tabular-nums"
                  value={modal.dueDate}
                  onChange={(e) =>
                    setModal({ ...modal, dueDate: e.target.value })
                  }
                />
              </label>
            </div>

            <div className="proj-form-row">
              <label className="proj-field">
                <span className="proj-label">负责人（可选）</span>
                <input
                  type="text"
                  className="proj-input"
                  placeholder="成员姓名"
                  value={modal.assigneeName}
                  onChange={(e) =>
                    setModal({ ...modal, assigneeName: e.target.value })
                  }
                />
              </label>

              <label className="proj-field">
                <span className="proj-label">标签（逗号分隔）</span>
                <input
                  type="text"
                  className="proj-input"
                  placeholder="frontend, api"
                  value={modal.labelsText}
                  onChange={(e) =>
                    setModal({ ...modal, labelsText: e.target.value })
                  }
                />
              </label>
            </div>

            <label className="proj-field">
              <span className="proj-label">关联 `fdb://` URI（每行一个）</span>
              <textarea
                className="proj-textarea proj-textarea-mono"
                placeholder="fdb://kb/doc-id"
                value={modal.linkedUrisText}
                onChange={(e) =>
                  setModal({ ...modal, linkedUrisText: e.target.value })
                }
              />
            </label>

            <label className="proj-field">
              <span className="proj-label">描述</span>
              <textarea
                className="proj-textarea"
                placeholder="任务背景与验收标准"
                value={modal.description}
                onChange={(e) =>
                  setModal({ ...modal, description: e.target.value })
                }
              />
            </label>
          </div>
        ) : null}
      </ModalDialog>

      {/* Delete Task Confirmation Dialog */}
      <ModalDialog
        open={modal.kind === 'delete_task'}
        onOpenChange={(open) => {
          if (!open) setModal({ kind: 'none' });
        }}
        title="确认删除任务"
        description={
          modal.kind === 'delete_task'
            ? `确定要永久删除任务「${modal.taskTitle}」吗？此操作无法撤销。`
            : undefined
        }
        footer={
          modal.kind === 'delete_task' ? (
            <div className="proj-dialog-footer-actions">
              <button
                type="button"
                className="proj-btn-secondary"
                onClick={() => setModal({ kind: 'none' })}
              >
                取消
              </button>
              <button
                type="button"
                className="proj-btn-danger"
                disabled={busy}
                onClick={() => void handleConfirmDeleteTask()}
              >
                <Trash2 size={14} strokeWidth={1.75} />
                <span>确认删除</span>
              </button>
            </div>
          ) : null
        }
      >
        <p className="proj-confirm-note">
          删除后该任务及其关联记录将从当前项目中移除。
        </p>
      </ModalDialog>
    </PageFrame>
  );
}
