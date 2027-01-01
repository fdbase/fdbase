import { useState, type KeyboardEvent } from 'react';
import { Clock, PanelRight, RotateCcw, Shield, Ban } from 'lucide-react';
import type {
  ResumeWorkflowRequest,
  WorkflowDefinitionSummary,
  WorkflowRunDetail,
  WorkflowRunId,
  WorkflowRunSummary,
} from '../../api/workflows';
import { Sheet } from '../../primitives';
import { useSidePaneOptional } from '../../shell/sidepane';
import {
  RUN_STATUS_LABELS,
  STEP_KIND_LABELS,
  STEP_STATUS_LABELS,
  TRIGGER_KIND_LABELS,
} from './workflowConstants';
import {
  formatDateTime,
  formatDuration,
  formatJsonCompact,
} from './workflowHelpers';

export interface WorkflowLedgerSheetProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  workflow: WorkflowDefinitionSummary | null;
  runs: WorkflowRunSummary[];
  selectedRunDetail: WorkflowRunDetail | null;
  focusedStepKey: string | null;
  busy: boolean;
  phase: string;
  onSelectRun: (runId: WorkflowRunId) => void;
  onResumeRun: (runId: WorkflowRunId, req: ResumeWorkflowRequest) => void;
  onCancelRun: (runId: WorkflowRunId) => void;
  onRetryRun: (runId: WorkflowRunId, fromScratch: boolean) => void;
}

export function WorkflowLedgerSheet({
  open,
  onOpenChange,
  workflow,
  runs,
  selectedRunDetail,
  focusedStepKey,
  busy,
  phase,
  onSelectRun,
  onResumeRun,
  onCancelRun,
  onRetryRun,
}: WorkflowLedgerSheetProps) {
  const sidePane = useSidePaneOptional();
  const [approvalNote, setApprovalNote] = useState('');

  const handleNoteKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === 'Enter') {
      event.preventDefault();
    }
  };

  const activeRun = selectedRunDetail?.run ?? null;
  const canCancel =
    activeRun !== null &&
    (activeRun.status === 'pending' ||
      activeRun.status === 'running' ||
      activeRun.status === 'waiting_approval');
  const canRetry =
    activeRun !== null &&
    (activeRun.status === 'failed' || activeRun.status === 'cancelled');

  return (
    <Sheet
      side="right"
      className="wf-ledger-sheet"
      open={open}
      onOpenChange={onOpenChange}
      title="工作流运行账本"
      description={
        workflow
          ? `当前工作流：${workflow.name} · 共 ${runs.length} 条持久化运行记录`
          : `共 ${runs.length} 条持久化运行记录`
      }
    >
      <div className="wf-ledger-body">
        <div className="wf-ledger-runs" role="list">
          {runs.length === 0 ? (
            <div className="wf-rail-empty">
              <p className="wf-empty-desc">暂无运行记录。</p>
            </div>
          ) : (
            runs.map((run) => {
              const isSelected = activeRun?.id === run.id;
              const dotTone =
                run.status === 'waiting_approval'
                  ? 'needs-you'
                  : run.status === 'failed'
                    ? 'failed'
                    : run.status === 'running'
                      ? 'active'
                      : null;

              return (
                <button
                  key={run.id}
                  type="button"
                  role="listitem"
                  className={`wf-run-row${isSelected ? ' is-selected' : ''}`}
                  onClick={() => onSelectRun(run.id)}
                >
                  <div className="wf-run-row-top">
                    <span className={`wf-status-pill is-${run.status}`}>
                      {dotTone ? (
                        <span
                          className={`wf-status-dot is-${dotTone}`}
                          aria-hidden="true"
                        />
                      ) : null}
                      <span>{RUN_STATUS_LABELS[run.status]}</span>
                    </span>
                    <span className="wf-run-time tabular-nums">
                      <Clock size={11} strokeWidth={1.75} />
                      <span>{formatDateTime(run.started_at)}</span>
                      <span>·</span>
                      <span>
                        {formatDuration(run.started_at, run.finished_at)}
                      </span>
                    </span>
                  </div>

                  <div className="wf-run-row-meta">
                    <span className="wf-mono-inline">{run.id.slice(0, 8)}</span>
                    <span className="wf-version-tag tabular-nums">
                      v{run.workflow_version ?? 1}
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

        {selectedRunDetail && activeRun ? (
          <div className="wf-checkpoints-section">
            <div className="wf-checkpoints-header">
              <div className="wf-step-identity">
                <span className="wf-rail-title">节点检查点明细</span>
                <span className="wf-version-tag tabular-nums">
                  v{activeRun.workflow_version ?? 1} ·{' '}
                  {formatDuration(activeRun.started_at, activeRun.finished_at)}
                </span>
              </div>
              <div className="wf-step-identity">
                {sidePane ? (
                  <button
                    type="button"
                    className="wf-btn-secondary"
                    onClick={() => {
                      sidePane.openSidePaneTab({
                        kind: 'workflow_run',
                        title: `运行 ${activeRun.id.slice(0, 8)}`,
                        uri: `fdb://${activeRun.space_id}/workflows/runs/${activeRun.id}`,
                        payload: {
                          workflowRunId: activeRun.id,
                          workflowId: activeRun.workflow_id,
                        },
                      });
                      onOpenChange(false);
                    }}
                  >
                    <PanelRight size={12} strokeWidth={1.75} />
                    <span>在副屏打开</span>
                  </button>
                ) : null}
                <span className={`wf-status-pill is-${activeRun.status}`}>
                  {RUN_STATUS_LABELS[activeRun.status]}
                </span>
              </div>
            </div>

            {canCancel || canRetry ? (
              <div className="wf-run-control-bar">
                {canCancel ? (
                  <button
                    type="button"
                    className="wf-btn-secondary"
                    data-testid="workflow-run-cancel-btn"
                    disabled={busy}
                    onClick={() => onCancelRun(activeRun.id)}
                  >
                    <Ban size={12} strokeWidth={1.75} />
                    <span>
                      {phase === 'cancelling' ? '取消中…' : '取消运行'}
                    </span>
                  </button>
                ) : null}
                {canRetry ? (
                  <>
                    <button
                      type="button"
                      className="wf-btn-primary"
                      data-testid="workflow-run-retry-btn"
                      disabled={busy}
                      onClick={() => onRetryRun(activeRun.id, false)}
                    >
                      <RotateCcw size={12} strokeWidth={1.75} />
                      <span>
                        {phase === 'retrying' ? '重试中…' : '从断点重试'}
                      </span>
                    </button>
                    <button
                      type="button"
                      className="wf-btn-secondary"
                      disabled={busy}
                      onClick={() => onRetryRun(activeRun.id, true)}
                    >
                      <span>从头重跑</span>
                    </button>
                  </>
                ) : null}
              </div>
            ) : null}

            {activeRun.error_message ? (
              <div className="wf-checkpoint-error" role="alert">
                {activeRun.error_message}
              </div>
            ) : null}

            <div className="wf-io-block">
              <span className="wf-step-meta-label">运行输入 (input_json)</span>
              <pre className="wf-json-preview selectable">
                {formatJsonCompact(activeRun.input_json)}
              </pre>
            </div>

            <div className="wf-checkpoints-list">
              {selectedRunDetail.steps.map((stepRun) => {
                const isFocused = focusedStepKey === stepRun.step_key;
                const isSkipped = stepRun.status === 'skipped';
                return (
                  <article
                    key={stepRun.id}
                    className={`wf-checkpoint-card${isFocused ? ' is-focused' : ''}${
                      isSkipped ? ' is-skipped' : ''
                    }`}
                  >
                    <div className="wf-checkpoint-top">
                      <div className="wf-step-identity">
                        <span className="wf-step-key">{stepRun.step_key}</span>
                        <span className="wf-step-name truncate">
                          {stepRun.step_name}
                        </span>
                      </div>
                      <span className={`wf-status-pill is-${stepRun.status}`}>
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
                      <span className="wf-meta-pill tabular-nums">
                        耗时:{' '}
                        {formatDuration(
                          stepRun.started_at,
                          stepRun.finished_at,
                        )}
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

                    <div className="wf-io-grid">
                      <div className="wf-io-block">
                        <span className="wf-step-meta-label">节点输入</span>
                        <pre className="wf-json-preview selectable">
                          {formatJsonCompact(stepRun.input_json)}
                        </pre>
                      </div>
                      <div className="wf-io-block">
                        <span className="wf-step-meta-label">节点输出</span>
                        <pre className="wf-json-preview selectable">
                          {formatJsonCompact(stepRun.output_json)}
                        </pre>
                      </div>
                    </div>

                    {stepRun.status === 'waiting_approval' ? (
                      <div className="wf-checkpoint-approval-box">
                        <input
                          type="text"
                          className="wf-input"
                          placeholder="审批意见（可选）"
                          value={approvalNote}
                          onChange={(e) => setApprovalNote(e.target.value)}
                          onKeyDown={handleNoteKeyDown}
                        />
                        <div className="wf-checkpoint-actions">
                          <button
                            type="button"
                            className="wf-btn-secondary"
                            disabled={busy}
                            onClick={() => {
                              onResumeRun(activeRun.id, {
                                step_run_id: stepRun.id,
                                approved: false,
                                note:
                                  approvalNote.trim() || '在运行账本中拒绝',
                              });
                              setApprovalNote('');
                            }}
                          >
                            拒绝并终止
                          </button>
                          <button
                            type="button"
                            className="wf-btn-primary"
                            disabled={busy}
                            onClick={() => {
                              onResumeRun(activeRun.id, {
                                step_run_id: stepRun.id,
                                approved: true,
                                note:
                                  approvalNote.trim() ||
                                  '在运行账本中批准续跑',
                              });
                              setApprovalNote('');
                            }}
                          >
                            {phase === 'resuming'
                              ? '续跑中…'
                              : '批准并断点续跑'}
                          </button>
                        </div>
                      </div>
                    ) : null}
                  </article>
                );
              })}
            </div>
          </div>
        ) : null}
      </div>
    </Sheet>
  );
}
