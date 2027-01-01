import { useMemo } from 'react';
import { ArrowDown, GitBranch, Pencil, Shield, Trash2 } from 'lucide-react';
import type {
  WorkflowDefinitionSummary,
  WorkflowRunDetail,
  WorkflowStepRunSummary,
} from '../../api/workflows';
import { ActionTooltip, BaseSwitch } from '../../primitives';
import {
  RUN_STATUS_LABELS,
  STEP_KIND_LABELS,
  STEP_STATUS_LABELS,
  TRIGGER_KIND_LABELS,
} from './workflowConstants';
import {
  buildDagLayers,
  formatJsonCompact,
  summarizeWhen,
} from './workflowHelpers';
import { WorkflowTriggerSummaryStrip } from './WorkflowTriggerSummaryStrip';

export interface WorkflowDagCanvasProps {
  workflow: WorkflowDefinitionSummary | null;
  activeRunDetail: WorkflowRunDetail | null;
  busy: boolean;
  onToggleEnabled: (enabled: boolean) => void;
  onEdit: () => void;
  onDelete: () => void;
  onInspectRunStep: (stepKey: string) => void;
}

export function WorkflowDagCanvas({
  workflow,
  activeRunDetail,
  busy,
  onToggleEnabled,
  onEdit,
  onDelete,
  onInspectRunStep,
}: WorkflowDagCanvasProps) {
  const dagLayers = useMemo(
    () => (workflow ? buildDagLayers(workflow.steps) : []),
    [workflow],
  );

  const stepRunByKey = useMemo(() => {
    const map = new Map<string, WorkflowStepRunSummary>();
    if (
      activeRunDetail &&
      workflow &&
      activeRunDetail.run.workflow_id === workflow.id
    ) {
      for (const stepRun of activeRunDetail.steps) {
        map.set(stepRun.step_key, stepRun);
      }
    }
    return map;
  }, [activeRunDetail, workflow]);

  if (!workflow) {
    return (
      <section className="wf-canvas" aria-label="工作流 DAG 编排画布">
        <div className="wf-empty-state">
          <GitBranch size={28} strokeWidth={1.5} />
          <p className="wf-empty-title">选择或新建工作流</p>
          <p className="wf-empty-desc">
            支持可视化 DAG 分支编排、条件路由、定时/事件/Webhook 触发与人工审批断点续跑。
          </p>
        </div>
      </section>
    );
  }

  const activeRunForWorkflow =
    activeRunDetail && activeRunDetail.run.workflow_id === workflow.id
      ? activeRunDetail.run
      : null;

  return (
    <section className="wf-canvas" aria-label="工作流 DAG 编排画布">
      <header className="wf-canvas-header">
        <div className="wf-canvas-heading">
          <div className="wf-canvas-title-row">
            <h2 className="wf-canvas-title">{workflow.name}</h2>
            <span className="wf-meta-pill">
              {TRIGGER_KIND_LABELS[workflow.trigger_kind]}
            </span>
            <span className="wf-version-tag tabular-nums">
              v{workflow.version}
            </span>
            {activeRunForWorkflow ? (
              <span
                className={`wf-status-pill is-${activeRunForWorkflow.status}`}
              >
                最近运行：{RUN_STATUS_LABELS[activeRunForWorkflow.status]}
              </span>
            ) : null}
          </div>
          {workflow.description ? (
            <p className="wf-canvas-desc">{workflow.description}</p>
          ) : null}
        </div>

        <div className="wf-canvas-controls">
          <label className="wf-switch-label">
            <span>{workflow.enabled ? '已启用' : '已停用'}</span>
            <BaseSwitch
              ariaLabel="启用或停用工作流"
              checked={workflow.enabled}
              onCheckedChange={onToggleEnabled}
            />
          </label>

          <button
            type="button"
            className="wf-btn-secondary"
            data-testid="workflow-edit-btn"
            disabled={busy}
            onClick={onEdit}
          >
            <Pencil size={13} strokeWidth={1.75} />
            <span>编辑</span>
          </button>

          <ActionTooltip label="删除工作流">
            <button
              type="button"
              className="wf-icon-btn"
              aria-label="删除工作流"
              disabled={busy}
              onClick={onDelete}
            >
              <Trash2 size={14} strokeWidth={1.75} />
            </button>
          </ActionTooltip>
        </div>
      </header>

      <WorkflowTriggerSummaryStrip workflow={workflow} />

      <div className="wf-dag-layers" role="list">
        {dagLayers.length === 0 ? (
          <div className="wf-empty-state">
            <p className="wf-empty-title">当前工作流尚无步骤节点</p>
          </div>
        ) : (
          dagLayers.map((layer, layerIdx) => (
            <div key={layer.layerIndex} className="wf-dag-layer-group">
              {layerIdx > 0 ? (
                <div className="wf-dag-connector" aria-hidden="true">
                  <span className="wf-dag-connector-line" />
                  <ArrowDown size={13} strokeWidth={1.75} />
                </div>
              ) : null}

              <div className="wf-dag-layer-row">
                {layer.steps.map(({ step, originalIndex }) => {
                  const isHitl = Boolean(step.requires_approval);
                  const stepRun = stepRunByKey.get(step.step_key);
                  const whenSummary = summarizeWhen(step.when);
                  const dotTone =
                    stepRun?.status === 'waiting_approval'
                      ? 'needs-you'
                      : stepRun?.status === 'failed'
                        ? 'failed'
                        : stepRun?.status === 'running' ||
                            stepRun?.status === 'succeeded'
                          ? 'active'
                          : null;

                  return (
                    <article
                      key={`${step.step_key}-${originalIndex}`}
                      role="listitem"
                      className={`wf-step-card${isHitl ? ' is-hitl' : ''}${
                        stepRun?.status === 'skipped' ? ' is-skipped' : ''
                      }`}
                    >
                      <div className="wf-step-card-top">
                        <div className="wf-step-identity">
                          <span className="wf-step-index tabular-nums">
                            {String(originalIndex + 1).padStart(2, '0')}
                          </span>
                          <span className="wf-step-key">{step.step_key}</span>
                          <span className="wf-step-name truncate">
                            {step.name}
                          </span>
                        </div>

                        <div className="wf-step-badges">
                          <span className={`wf-kind-badge is-${step.kind}`}>
                            {STEP_KIND_LABELS[step.kind]}
                          </span>
                          {isHitl ? (
                            <span className="wf-hitl-badge">
                              <Shield size={11} strokeWidth={2} />
                              <span>人工审批</span>
                            </span>
                          ) : null}
                          {stepRun ? (
                            <button
                              type="button"
                              className={`wf-status-pill is-${stepRun.status}`}
                              onClick={() => onInspectRunStep(step.step_key)}
                            >
                              {dotTone ? (
                                <span
                                  className={`wf-status-dot is-${dotTone}`}
                                  aria-hidden="true"
                                />
                              ) : null}
                              <span>{STEP_STATUS_LABELS[stepRun.status]}</span>
                            </button>
                          ) : null}
                        </div>
                      </div>

                      <div className="wf-step-card-body">
                        {step.depends_on.length > 0 ||
                        whenSummary ||
                        step.timeout_secs ||
                        step.max_retries ||
                        step.continue_on_error ? (
                          <div className="wf-step-meta-strip">
                            {step.depends_on.length > 0 ? (
                              <div className="wf-step-deps-row">
                                <span className="wf-step-meta-label">依赖</span>
                                <div className="wf-chip-group">
                                  {step.depends_on.map((dep) => (
                                    <span key={dep} className="wf-dep-chip">
                                      {dep}
                                    </span>
                                  ))}
                                </div>
                              </div>
                            ) : null}
                            {whenSummary ? (
                              <span className="wf-when-chip">
                                <GitBranch size={10} strokeWidth={2} />
                                <span>{whenSummary}</span>
                              </span>
                            ) : null}
                            {step.timeout_secs ? (
                              <span className="wf-meta-pill tabular-nums">
                                超时 {step.timeout_secs}s
                              </span>
                            ) : null}
                            {step.max_retries ? (
                              <span className="wf-meta-pill tabular-nums">
                                重试 ≤{step.max_retries}
                              </span>
                            ) : null}
                            {step.continue_on_error ? (
                              <span className="wf-meta-pill">容错继续</span>
                            ) : null}
                          </div>
                        ) : null}

                        <pre className="wf-json-preview selectable">
                          {formatJsonCompact(step.config_json)}
                        </pre>
                      </div>
                    </article>
                  );
                })}
              </div>
            </div>
          ))
        )}
      </div>
    </section>
  );
}
