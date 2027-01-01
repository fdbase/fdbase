import { useMemo, useState, type KeyboardEvent } from 'react';
import {
  ArrowDown,
  ArrowUp,
  Clock,
  GitBranch,
  History,
  Play,
  Plus,
  RefreshCw,
  Shield,
  Trash2,
  Workflow,
  X,
} from 'lucide-react';
import type {
  WorkflowId,
  WorkflowRunStatus,
  WorkflowStepKind,
  WorkflowStepSpec,
  WorkflowStepStatus,
  WorkflowTriggerKind,
} from '../api/workflows';
import { useWorkflows } from '../hooks/useWorkflows';
import {
  ActionTooltip,
  BaseSwitch,
  ModalDialog,
  PageFrame,
  Select,
  Sheet,
} from '../primitives';
import { useAppActions, useAppWorkspace } from '../state/app-store';
import './workflows.css';

export interface WorkflowsViewProps {
  rosterCollapsed?: boolean;
}

interface StepDraft {
  step_key: string;
  name: string;
  kind: WorkflowStepKind;
  dependsOnText: string;
  requires_approval: boolean;
  configText: string;
}

type WorkflowsModalState =
  | { kind: 'none' }
  | {
      kind: 'create_workflow';
      name: string;
      description: string;
      triggerKind: WorkflowTriggerKind;
      steps: StepDraft[];
    }
  | {
      kind: 'delete_workflow';
      workflowId: WorkflowId;
      workflowName: string;
    };

type LedgerDrawerState = { open: false } | { open: true };

const TRIGGER_KIND_LABELS: Record<WorkflowTriggerKind, string> = {
  manual: '手动触发',
  webhook: 'Webhook',
  schedule: '定时调度',
  event: '事件驱动',
};

const TRIGGER_KIND_OPTIONS = [
  { value: 'manual', label: '手动触发 (Manual)' },
  { value: 'webhook', label: 'Webhook 回调' },
  { value: 'schedule', label: '定时调度 (Schedule)' },
  { value: 'event', label: '事件驱动 (Event)' },
];

const STEP_KIND_LABELS: Record<WorkflowStepKind, string> = {
  compute: 'Compute',
  condition: 'Condition',
  write_action: 'WriteAction (HITL)',
  notify: 'Notify',
};

const STEP_KIND_OPTIONS = [
  { value: 'compute', label: 'Compute · 计算节点' },
  { value: 'condition', label: 'Condition · 条件分支' },
  { value: 'write_action', label: 'WriteAction · 写入动作 (HITL)' },
  { value: 'notify', label: 'Notify · 通知推送' },
];

const RUN_STATUS_LABELS: Record<WorkflowRunStatus, string> = {
  pending: '排队中',
  running: '执行中',
  waiting_approval: '等待审批',
  succeeded: '已完成',
  failed: '失败',
  cancelled: '已取消',
};

const STEP_STATUS_LABELS: Record<WorkflowStepStatus, string> = {
  pending: '待执行',
  running: '执行中',
  waiting_approval: '等待审批',
  succeeded: '已完成',
  failed: '失败',
  skipped: '已跳过',
};

function isImeComposing(event: KeyboardEvent): boolean {
  return event.nativeEvent.isComposing || event.keyCode === 229;
}

function parseCommaList(raw: string): string[] {
  return raw
    .split(/[,，]/)
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

function formatDateTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  const ss = String(date.getSeconds()).padStart(2, '0');
  return `${m}-${d} ${hh}:${mm}:${ss}`;
}

function formatJsonCompact(value: unknown): string {
  if (value === null || value === undefined) return '{}';
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function parseJsonSafe(raw: string, fallback: unknown): unknown {
  const trimmed = raw.trim();
  if (!trimmed) return fallback;
  try {
    return JSON.parse(trimmed) as unknown;
  } catch {
    return fallback;
  }
}

function createInitialSteps(): StepDraft[] {
  return [
    {
      step_key: 'step_1',
      name: '数据采集与预处理',
      kind: 'compute',
      dependsOnText: '',
      requires_approval: false,
      configText: '{"op": "extract"}',
    },
    {
      step_key: 'step_2',
      name: '受控写入操作',
      kind: 'write_action',
      dependsOnText: 'step_1',
      requires_approval: true,
      configText: '{"target": "tables"}',
    },
  ];
}

export function WorkflowsView({ rosterCollapsed }: WorkflowsViewProps) {
  const { spaces, activeSpaceId } = useAppWorkspace();
  const { setActiveSpaceId } = useAppActions();
  const [modal, setModal] = useState<WorkflowsModalState>({ kind: 'none' });
  const [ledgerDrawer, setLedgerDrawer] = useState<LedgerDrawerState>({
    open: false,
  });

  const wf = useWorkflows(activeSpaceId);

  const spaceOptions = useMemo(
    () => spaces.map((s) => ({ value: s.id, label: s.name })),
    [spaces],
  );

  const wfBusy = wf.phase !== 'idle';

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

  const openCreateWorkflowModal = () => {
    setModal({
      kind: 'create_workflow',
      name: '',
      description: '',
      triggerKind: 'manual',
      steps: createInitialSteps(),
    });
  };

  const handleCreateWorkflowSubmit = async () => {
    if (modal.kind !== 'create_workflow' || !activeSpaceId) return;
    const name = modal.name.trim();
    if (!name || modal.steps.length === 0) return;

    const steps: WorkflowStepSpec[] = modal.steps.map((step, index) => {
      const key = step.step_key.trim() || `step_${index + 1}`;
      return {
        step_key: key,
        name: step.name.trim() || key,
        kind: step.kind,
        depends_on: parseCommaList(step.dependsOnText),
        requires_approval:
          step.kind === 'write_action' ? true : step.requires_approval,
        config_json: parseJsonSafe(step.configText, {}),
      };
    });

    await wf.createWorkflow({
      space_id: activeSpaceId,
      name,
      description: modal.description.trim() || null,
      trigger_kind: modal.triggerKind,
      steps,
      enabled: true,
    });
    setModal({ kind: 'none' });
  };

  const handleConfirmDeleteWorkflow = async () => {
    if (modal.kind !== 'delete_workflow') return;
    await wf.deleteWorkflow(modal.workflowId);
    setModal({ kind: 'none' });
  };

  const handleTriggerWorkflow = async () => {
    if (!wf.selectedWorkflow) return;
    const detail = await wf.triggerSelected({ source: 'web_console' });
    if (detail) {
      setLedgerDrawer({ open: true });
    }
  };

  const handleOpenLedger = async () => {
    setLedgerDrawer({ open: true });
    if (wf.runs.length > 0 && !wf.selectedRunDetail) {
      try {
        await wf.openRunDetail(wf.runs[0].id);
      } catch {
        // Error banner is handled by hook.
      }
    }
  };

  const updateStepDraft = (
    index: number,
    updater: (prev: StepDraft) => StepDraft,
  ) => {
    if (modal.kind !== 'create_workflow') return;
    setModal({
      ...modal,
      steps: modal.steps.map((s, idx) => (idx === index ? updater(s) : s)),
    });
  };

  const moveStepDraft = (index: number, direction: -1 | 1) => {
    if (modal.kind !== 'create_workflow') return;
    const target = index + direction;
    if (target < 0 || target >= modal.steps.length) return;
    const next = modal.steps.slice();
    const [moved] = next.splice(index, 1);
    next.splice(target, 0, moved);
    setModal({ ...modal, steps: next });
  };

  const removeStepDraft = (index: number) => {
    if (modal.kind !== 'create_workflow' || modal.steps.length <= 1) return;
    setModal({
      ...modal,
      steps: modal.steps.filter((_, idx) => idx !== index),
    });
  };

  const addStepDraft = () => {
    if (modal.kind !== 'create_workflow') return;
    const nextIdx = modal.steps.length + 1;
    const prevKey = modal.steps[modal.steps.length - 1]?.step_key ?? '';
    setModal({
      ...modal,
      steps: [
        ...modal.steps,
        {
          step_key: `step_${nextIdx}`,
          name: `步骤 ${nextIdx}`,
          kind: 'compute',
          dependsOnText: prevKey,
          requires_approval: false,
          configText: '{}',
        },
      ],
    });
  };

  return (
    <PageFrame
      className={`wf-page${rosterCollapsed ? ' is-wide' : ''}`}
      title={
        <div className="wf-toolbar-left">
          {spaceOptions.length > 0 && activeSpaceId ? (
            <Select
              ariaLabel="选择空间"
              className="wf-space-select"
              value={activeSpaceId}
              onChange={(val) => setActiveSpaceId(val)}
              options={spaceOptions}
            />
          ) : null}
        </div>
      }
      actions={
        <div className="wf-toolbar-right">
          <ActionTooltip label="刷新数据">
            <button
              type="button"
              className="wf-icon-btn"
              aria-label="刷新数据"
              disabled={wfBusy || !activeSpaceId}
              onClick={() => void wf.refresh()}
            >
              <RefreshCw size={14} strokeWidth={1.75} />
            </button>
          </ActionTooltip>

          <button
            type="button"
            className="wf-btn-secondary"
            data-testid="workflow-ledger-btn"
            disabled={!activeSpaceId}
            onClick={() => void handleOpenLedger()}
          >
            <History size={14} strokeWidth={1.75} />
            <span>运行账本</span>
            <span className="wf-count-chip tabular-nums">
              {wf.runs.length}
            </span>
          </button>

          {wf.selectedWorkflow ? (
            <button
              type="button"
              className="wf-btn-primary"
              data-testid="workflow-trigger-btn"
              disabled={wfBusy || !wf.selectedWorkflow.enabled}
              onClick={() => void handleTriggerWorkflow()}
            >
              <Play size={14} strokeWidth={2} />
              <span>{wf.phase === 'running' ? '运行中…' : '立即运行'}</span>
            </button>
          ) : (
            <button
              type="button"
              className="wf-btn-primary"
              disabled={!activeSpaceId}
              onClick={openCreateWorkflowModal}
            >
              <Plus size={14} strokeWidth={2} />
              <span>新建工作流</span>
            </button>
          )}
        </div>
      }
    >
      <div className="wf-content">
        {wf.error ? (
          <div className="wf-banner-error" role="alert">
            <span>{wf.error}</span>
            <button
              type="button"
              className="wf-btn-secondary"
              onClick={() => wf.clearError()}
            >
              关闭
            </button>
          </div>
        ) : null}

        {wf.notice ? (
          <div className="wf-banner-notice" role="status">
            <span>{wf.notice}</span>
            <button
              type="button"
              className="wf-icon-btn"
              aria-label="关闭提示"
              onClick={() => wf.clearNotice()}
            >
              <X size={13} strokeWidth={1.75} />
            </button>
          </div>
        ) : null}

        {!activeSpaceId ? (
          <div className="wf-empty-state">
            <Workflow size={28} strokeWidth={1.5} />
            <p className="wf-empty-title">请先选择一个工作空间</p>
          </div>
        ) : (
          <div className="wf-split-layout">
            {/* Left Workflow Rail */}
            <aside className="wf-rail" aria-label="工作流列表">
              <div className="wf-rail-header">
                <span className="wf-rail-title">
                  工作流（<span className="tabular-nums">{wf.workflows.length}</span>）
                </span>
                <button
                  type="button"
                  className="wf-rail-add-btn"
                  onClick={openCreateWorkflowModal}
                >
                  <Plus size={13} strokeWidth={2} />
                  <span>新建工作流</span>
                </button>
              </div>

              {wf.workflows.length === 0 ? (
                <div className="wf-rail-empty">
                  <p className="wf-empty-desc">暂无工作流。</p>
                </div>
              ) : (
                <div className="wf-rail-list" role="list">
                  {wf.workflows.map((item) => {
                    const isSelected = item.id === wf.selectedWorkflowId;
                    return (
                      <button
                        key={item.id}
                        type="button"
                        role="listitem"
                        className={`wf-rail-item${isSelected ? ' is-selected' : ''}`}
                        onClick={() => wf.setSelectedWorkflowId(item.id)}
                      >
                        <div className="wf-rail-item-top">
                          <span className="wf-rail-item-name">{item.name}</span>
                          <span className="wf-version-tag tabular-nums">
                            v{item.version}
                          </span>
                        </div>
                        <div className="wf-rail-item-meta">
                          <span className="wf-meta-pill">
                            {TRIGGER_KIND_LABELS[item.trigger_kind]}
                          </span>
                          <span className="wf-meta-pill tabular-nums">
                            {item.steps.length} 步
                          </span>
                          {!item.enabled ? (
                            <span className="wf-meta-pill is-muted">已停用</span>
                          ) : null}
                        </div>
                      </button>
                    );
                  })}
                </div>
              )}
            </aside>

            {/* Main DAG Node Canvas */}
            <section className="wf-canvas" aria-label="工作流 DAG 编排画布">
              {!wf.selectedWorkflow ? (
                <div className="wf-empty-state">
                  <GitBranch size={28} strokeWidth={1.5} />
                  <p className="wf-empty-title">选择或新建工作流</p>
                </div>
              ) : (
                <>
                  <header className="wf-canvas-header">
                    <div className="wf-canvas-heading">
                      <div className="wf-canvas-title-row">
                        <h2 className="wf-canvas-title">
                          {wf.selectedWorkflow.name}
                        </h2>
                        <span className="wf-meta-pill">
                          {TRIGGER_KIND_LABELS[wf.selectedWorkflow.trigger_kind]}
                        </span>
                        <span className="wf-version-tag tabular-nums">
                          v{wf.selectedWorkflow.version}
                        </span>
                      </div>
                      {wf.selectedWorkflow.description ? (
                        <p className="wf-canvas-desc">
                          {wf.selectedWorkflow.description}
                        </p>
                      ) : null}
                    </div>

                    <div className="wf-canvas-controls">
                      <label className="wf-switch-label">
                        <span>{wf.selectedWorkflow.enabled ? '已启用' : '已停用'}</span>
                        <BaseSwitch
                          ariaLabel="启用或停用工作流"
                          checked={wf.selectedWorkflow.enabled}
                          onCheckedChange={(checked) => {
                            if (!wf.selectedWorkflow) return;
                            void wf.updateWorkflow(wf.selectedWorkflow.id, {
                              enabled: checked,
                            });
                          }}
                        />
                      </label>

                      <ActionTooltip label="删除工作流">
                        <button
                          type="button"
                          className="wf-icon-btn"
                          aria-label="删除工作流"
                          disabled={wfBusy}
                          onClick={() => {
                            if (!wf.selectedWorkflow) return;
                            setModal({
                              kind: 'delete_workflow',
                              workflowId: wf.selectedWorkflow.id,
                              workflowName: wf.selectedWorkflow.name,
                            });
                          }}
                        >
                          <Trash2 size={14} strokeWidth={1.75} />
                        </button>
                      </ActionTooltip>
                    </div>
                  </header>

                  <div className="wf-dag-flow" role="list">
                    {wf.selectedWorkflow.steps.length === 0 ? (
                      <div className="wf-empty-state">
                        <p className="wf-empty-title">当前工作流尚无步骤节点</p>
                      </div>
                    ) : (
                      wf.selectedWorkflow.steps.map((step, index) => {
                        const isHitl =
                          step.kind === 'write_action' || step.requires_approval;
                        return (
                          <div
                            key={`${step.step_key}-${index}`}
                            className="wf-dag-item"
                            role="listitem"
                          >
                            {index > 0 ? (
                              <div
                                className="wf-dag-connector"
                                aria-hidden="true"
                              >
                                <span className="wf-dag-connector-line" />
                                {step.depends_on.length > 0 ? (
                                  <span className="wf-dag-depends-pill">
                                    depends_on: {step.depends_on.join(', ')}
                                  </span>
                                ) : null}
                                <ArrowDown size={13} strokeWidth={1.75} />
                              </div>
                            ) : null}

                            <article
                              className={`wf-step-card${isHitl ? ' is-hitl' : ''}`}
                            >
                              <div className="wf-step-card-top">
                                <div className="wf-step-identity">
                                  <span className="wf-step-index tabular-nums">
                                    {String(index + 1).padStart(2, '0')}
                                  </span>
                                  <span className="wf-step-key">
                                    {step.step_key}
                                  </span>
                                  <span className="wf-step-name">
                                    {step.name}
                                  </span>
                                </div>

                                <div className="wf-step-badges">
                                  <span
                                    className={`wf-kind-badge is-${step.kind}`}
                                  >
                                    {STEP_KIND_LABELS[step.kind]}
                                  </span>
                                  {isHitl ? (
                                    <span className="wf-hitl-badge">
                                      <Shield size={11} strokeWidth={2} />
                                      <span>HITL 审批门控</span>
                                    </span>
                                  ) : null}
                                </div>
                              </div>

                              <div className="wf-step-card-body">
                                {step.depends_on.length > 0 ? (
                                  <div className="wf-step-deps-row">
                                    <span className="wf-step-meta-label">
                                      上游依赖
                                    </span>
                                    <div className="wf-chip-group">
                                      {step.depends_on.map((dep) => (
                                        <span
                                          key={dep}
                                          className="wf-dep-chip"
                                        >
                                          {dep}
                                        </span>
                                      ))}
                                    </div>
                                  </div>
                                ) : null}

                                <pre className="wf-json-preview selectable">
                                  {formatJsonCompact(step.config_json)}
                                </pre>
                              </div>
                            </article>
                          </div>
                        );
                      })
                    )}
                  </div>
                </>
              )}
            </section>
          </div>
        )}
      </div>

      {/* Persistent Run Ledger Sheet Drawer */}
      <Sheet
        side="right"
        className="wf-ledger-sheet"
        open={ledgerDrawer.open}
        onOpenChange={(open) => setLedgerDrawer({ open })}
        title="工作流运行账本"
        description={
          wf.selectedWorkflow
            ? `当前工作流：${wf.selectedWorkflow.name} · 共 ${wf.runs.length} 条持久化运行记录`
            : `共 ${wf.runs.length} 条持久化运行记录`
        }
      >
        <div className="wf-ledger-body">
          <div className="wf-ledger-runs" role="list">
            {wf.runs.length === 0 ? (
              <div className="wf-rail-empty">
                <p className="wf-empty-desc">暂无运行记录。</p>
              </div>
            ) : (
              wf.runs.map((run) => {
                const isSelected = wf.selectedRunDetail?.run.id === run.id;
                return (
                  <button
                    key={run.id}
                    type="button"
                    role="listitem"
                    className={`wf-run-row${isSelected ? ' is-selected' : ''}`}
                    onClick={() => void wf.openRunDetail(run.id)}
                  >
                    <div className="wf-run-row-top">
                      <span className={`wf-status-pill is-${run.status}`}>
                        {RUN_STATUS_LABELS[run.status]}
                      </span>
                      <span className="wf-run-time tabular-nums">
                        <Clock size={11} strokeWidth={1.75} />
                        <span>{formatDateTime(run.started_at)}</span>
                      </span>
                    </div>

                    <div className="wf-run-row-meta">
                      <span className="wf-mono-inline">
                        {run.id.slice(0, 8)}
                      </span>
                      <span>{TRIGGER_KIND_LABELS[run.trigger_kind]}</span>
                      {run.waiting_approval_id ? (
                        <span className="wf-approval-badge">
                          <Shield size={10} strokeWidth={2} />
                          <span>
                            审批单 {run.waiting_approval_id.slice(0, 8)}
                          </span>
                        </span>
                      ) : null}
                    </div>
                  </button>
                );
              })
            )}
          </div>

          {wf.selectedRunDetail ? (
            <div className="wf-checkpoints-section">
              <div className="wf-checkpoints-header">
                <span className="wf-rail-title">节点检查点明细</span>
                <span
                  className={`wf-status-pill is-${wf.selectedRunDetail.run.status}`}
                >
                  {RUN_STATUS_LABELS[wf.selectedRunDetail.run.status]}
                </span>
              </div>

              <div className="wf-checkpoints-list">
                {wf.selectedRunDetail.steps.map((stepRun) => (
                  <article key={stepRun.id} className="wf-checkpoint-card">
                    <div className="wf-checkpoint-top">
                      <div className="wf-step-identity">
                        <span className="wf-step-key">{stepRun.step_key}</span>
                        <span className="wf-step-name">
                          {stepRun.step_name}
                        </span>
                      </div>
                      <span
                        className={`wf-status-pill is-${stepRun.status}`}
                      >
                        {STEP_STATUS_LABELS[stepRun.status]}
                      </span>
                    </div>

                    <div className="wf-checkpoint-meta">
                      <span className="wf-meta-pill">
                        {STEP_KIND_LABELS[stepRun.kind]}
                      </span>
                      <span className="wf-meta-pill tabular-nums">
                        尝试次数: {stepRun.attempt_count}
                      </span>
                      {stepRun.approval_id ? (
                        <span className="wf-approval-badge">
                          <Shield size={11} strokeWidth={2} />
                          <span>approval_id: {stepRun.approval_id}</span>
                        </span>
                      ) : null}
                    </div>

                    {stepRun.error_message ? (
                      <div className="wf-checkpoint-error">
                        {stepRun.error_message}
                      </div>
                    ) : null}

                    <pre className="wf-json-preview selectable">
                      {formatJsonCompact(stepRun.output_json)}
                    </pre>

                    {stepRun.status === 'waiting_approval' ? (
                      <div className="wf-checkpoint-actions">
                        <button
                          type="button"
                          className="wf-btn-secondary"
                          disabled={wfBusy}
                          onClick={() =>
                            void wf.resumeRun(wf.selectedRunDetail!.run.id, {
                              step_run_id: stepRun.id,
                              approved: false,
                              note: '在运行账本中拒绝',
                            })
                          }
                        >
                          拒绝并终止
                        </button>
                        <button
                          type="button"
                          className="wf-btn-primary"
                          disabled={wfBusy}
                          onClick={() =>
                            void wf.resumeRun(wf.selectedRunDetail!.run.id, {
                              step_run_id: stepRun.id,
                              approved: true,
                              note: '在运行账本中批准续跑',
                            })
                          }
                        >
                          {wf.phase === 'resuming' ? '续跑中…' : '批准并断点续跑'}
                        </button>
                      </div>
                    ) : null}
                  </article>
                ))}
              </div>
            </div>
          ) : null}
        </div>
      </Sheet>

      {/* Create Workflow Dialog */}
      <ModalDialog
        open={modal.kind === 'create_workflow'}
        onOpenChange={(open) => {
          if (!open) setModal({ kind: 'none' });
        }}
        title="新建工作流"
        className="wf-dialog-wide"
        footer={
          modal.kind === 'create_workflow' ? (
            <div className="wf-dialog-footer-actions">
              <button
                type="button"
                className="wf-btn-secondary"
                onClick={() => setModal({ kind: 'none' })}
              >
                取消
              </button>
              <button
                type="button"
                className="wf-btn-primary"
                disabled={
                  wfBusy || !modal.name.trim() || modal.steps.length === 0
                }
                onClick={() => void handleCreateWorkflowSubmit()}
              >
                {wf.phase === 'saving' ? '创建中…' : '创建工作流'}
              </button>
            </div>
          ) : null
        }
      >
        {modal.kind === 'create_workflow' ? (
          <div className="wf-form">
            <div className="wf-form-row">
              <label className="wf-field">
                <span className="wf-label">工作流名称</span>
                <input
                  type="text"
                  className="wf-input"
                  placeholder="例如：客户审批入库流水线"
                  value={modal.name}
                  onChange={(e) => setModal({ ...modal, name: e.target.value })}
                  onKeyDown={(e) =>
                    handleEnterSubmit(e, () => void handleCreateWorkflowSubmit())
                  }
                />
              </label>

              <label className="wf-field">
                <span className="wf-label">触发方式 (trigger_kind)</span>
                <Select
                  ariaLabel="触发方式"
                  value={modal.triggerKind}
                  onChange={(val) =>
                    setModal({
                      ...modal,
                      triggerKind: val as WorkflowTriggerKind,
                    })
                  }
                  options={TRIGGER_KIND_OPTIONS}
                />
              </label>
            </div>

            <label className="wf-field">
              <span className="wf-label">描述（可选）</span>
              <input
                type="text"
                className="wf-input"
                placeholder="说明该工作流的业务目标与输入输出约定"
                value={modal.description}
                onChange={(e) =>
                  setModal({ ...modal, description: e.target.value })
                }
              />
            </label>

            <div className="wf-steps-editor">
              <div className="wf-steps-editor-header">
                <span className="wf-label">
                  DAG 步骤编排（<span className="tabular-nums">{modal.steps.length}</span> 步）
                </span>
                <button
                  type="button"
                  className="wf-btn-secondary"
                  onClick={addStepDraft}
                >
                  <Plus size={13} strokeWidth={2} />
                  <span>添加节点</span>
                </button>
              </div>

              {modal.steps.map((step, index) => (
                <div key={index} className="wf-step-draft-card">
                  <div className="wf-step-draft-header">
                    <span className="wf-step-index tabular-nums">
                      #{index + 1}
                    </span>
                    <div className="wf-step-draft-tools">
                      <button
                        type="button"
                        className="wf-mini-btn"
                        aria-label="上移节点"
                        disabled={index === 0}
                        onClick={() => moveStepDraft(index, -1)}
                      >
                        <ArrowUp size={12} strokeWidth={1.75} />
                      </button>
                      <button
                        type="button"
                        className="wf-mini-btn"
                        aria-label="下移节点"
                        disabled={index === modal.steps.length - 1}
                        onClick={() => moveStepDraft(index, 1)}
                      >
                        <ArrowDown size={12} strokeWidth={1.75} />
                      </button>
                      <button
                        type="button"
                        className="wf-mini-btn"
                        aria-label="移除节点"
                        disabled={modal.steps.length <= 1}
                        onClick={() => removeStepDraft(index)}
                      >
                        <Trash2 size={12} strokeWidth={1.75} />
                      </button>
                    </div>
                  </div>

                  <div className="wf-form-row">
                    <label className="wf-field">
                      <span className="wf-label">step_key</span>
                      <input
                        type="text"
                        className="wf-input wf-mono-input"
                        value={step.step_key}
                        onChange={(e) =>
                          updateStepDraft(index, (prev) => ({
                            ...prev,
                            step_key: e.target.value,
                          }))
                        }
                      />
                    </label>

                    <label className="wf-field">
                      <span className="wf-label">节点名称</span>
                      <input
                        type="text"
                        className="wf-input"
                        value={step.name}
                        onChange={(e) =>
                          updateStepDraft(index, (prev) => ({
                            ...prev,
                            name: e.target.value,
                          }))
                        }
                      />
                    </label>
                  </div>

                  <div className="wf-form-row">
                    <label className="wf-field">
                      <span className="wf-label">节点类型</span>
                      <Select
                        ariaLabel={`节点 ${index + 1} 类型`}
                        value={step.kind}
                        onChange={(val) => {
                          const nextKind = val as WorkflowStepKind;
                          updateStepDraft(index, (prev) => ({
                            ...prev,
                            kind: nextKind,
                            requires_approval:
                              nextKind === 'write_action'
                                ? true
                                : prev.requires_approval,
                          }));
                        }}
                        options={STEP_KIND_OPTIONS}
                      />
                    </label>

                    <label className="wf-field">
                      <span className="wf-label">depends_on（逗号分隔）</span>
                      <input
                        type="text"
                        className="wf-input wf-mono-input"
                        placeholder="step_1"
                        value={step.dependsOnText}
                        onChange={(e) =>
                          updateStepDraft(index, (prev) => ({
                            ...prev,
                            dependsOnText: e.target.value,
                          }))
                        }
                      />
                    </label>
                  </div>

                  <label className="wf-field">
                    <span className="wf-label">config_json</span>
                    <input
                      type="text"
                      className="wf-input wf-mono-input"
                      value={step.configText}
                      onChange={(e) =>
                        updateStepDraft(index, (prev) => ({
                          ...prev,
                          configText: e.target.value,
                        }))
                      }
                    />
                  </label>
                </div>
              ))}
            </div>
          </div>
        ) : null}
      </ModalDialog>

      {/* Delete Workflow Confirmation Dialog */}
      <ModalDialog
        open={modal.kind === 'delete_workflow'}
        onOpenChange={(open) => {
          if (!open) setModal({ kind: 'none' });
        }}
        title="确认删除工作流"
        description={
          modal.kind === 'delete_workflow'
            ? `永久删除「${modal.workflowName}」及历史运行记录，不可撤销。`
            : undefined
        }
        footer={
          modal.kind === 'delete_workflow' ? (
            <div className="wf-dialog-footer-actions">
              <button
                type="button"
                className="wf-btn-secondary"
                onClick={() => setModal({ kind: 'none' })}
              >
                取消
              </button>
              <button
                type="button"
                className="wf-btn-danger"
                disabled={wfBusy}
                onClick={() => void handleConfirmDeleteWorkflow()}
              >
                <Trash2 size={14} strokeWidth={1.75} />
                <span>确认删除</span>
              </button>
            </div>
          ) : null
        }
      >
        {null}
      </ModalDialog>
    </PageFrame>
  );
}
