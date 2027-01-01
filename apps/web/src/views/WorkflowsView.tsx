import { useMemo, useState } from 'react';
import { History, Play, Plus, RefreshCw, Trash2, Workflow, X } from 'lucide-react';
import type { WorkflowId } from '../api/workflows';
import { useWorkflows } from '../hooks/useWorkflows';
import { ActionTooltip, ModalDialog, PageFrame, Select } from '../primitives';
import { useAppActions, useAppWorkspace } from '../state/app-store';
import { WorkflowBuilderDialog } from './workflows/WorkflowBuilderDialog';
import { WorkflowDagCanvas } from './workflows/WorkflowDagCanvas';
import { WorkflowLedgerSheet } from './workflows/WorkflowLedgerSheet';
import { WorkflowRail } from './workflows/WorkflowRail';
import { WorkflowRunTriggerDialog } from './workflows/WorkflowRunTriggerDialog';
import {
  createEmptyBuilderDraft,
  workflowToBuilderDraft,
  type WorkflowBuilderDraft,
} from './workflows/workflowHelpers';
import './workflows.css';

export interface WorkflowsViewProps {
  rosterCollapsed?: boolean;
}

type OverlayState =
  | { kind: 'none' }
  | { kind: 'builder'; draft: WorkflowBuilderDraft }
  | { kind: 'trigger' }
  | { kind: 'delete'; workflowId: WorkflowId; workflowName: string };

type LedgerState = { open: boolean; focusedStepKey: string | null };

export function WorkflowsView({ rosterCollapsed }: WorkflowsViewProps) {
  const { spaces, activeSpaceId } = useAppWorkspace();
  const { setActiveSpaceId } = useAppActions();
  const [overlay, setOverlay] = useState<OverlayState>({ kind: 'none' });
  const [ledger, setLedger] = useState<LedgerState>({
    open: false,
    focusedStepKey: null,
  });

  const wf = useWorkflows(activeSpaceId);
  const wfBusy = wf.phase !== 'idle';

  const spaceOptions = useMemo(
    () => spaces.map((s) => ({ value: s.id, label: s.name })),
    [spaces],
  );

  const openCreateBuilder = () => {
    setOverlay({ kind: 'builder', draft: createEmptyBuilderDraft() });
  };

  const openEditBuilder = () => {
    if (!wf.selectedWorkflow) return;
    setOverlay({
      kind: 'builder',
      draft: workflowToBuilderDraft(wf.selectedWorkflow),
    });
  };

  const handleOpenLedger = async (focusedStepKey: string | null = null) => {
    setLedger({ open: true, focusedStepKey });
    if (wf.runs.length > 0 && !wf.selectedRunDetail) {
      try {
        await wf.openRunDetail(wf.runs[0].id);
      } catch {
        // Error banner is handled by hook.
      }
    }
  };

  const handleTriggerConfirm = async (
    inputJson: unknown,
    idempotencyKey?: string,
  ) => {
    const detail = await wf.triggerSelected(inputJson, idempotencyKey);
    if (detail) {
      setLedger({ open: true, focusedStepKey: null });
    }
  };

  const handleConfirmDelete = async () => {
    if (overlay.kind !== 'delete') return;
    await wf.deleteWorkflow(overlay.workflowId);
    setOverlay({ kind: 'none' });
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
            onClick={() => void handleOpenLedger(null)}
          >
            <History size={14} strokeWidth={1.75} />
            <span>运行账本</span>
            <span className="wf-count-chip tabular-nums">{wf.runs.length}</span>
          </button>

          {wf.selectedWorkflow ? (
            <button
              type="button"
              className="wf-btn-primary"
              data-testid="workflow-trigger-btn"
              disabled={wfBusy || !wf.selectedWorkflow.enabled}
              onClick={() => setOverlay({ kind: 'trigger' })}
            >
              <Play size={14} strokeWidth={2} />
              <span>{wf.phase === 'running' ? '运行中…' : '立即运行'}</span>
            </button>
          ) : (
            <button
              type="button"
              className="wf-btn-primary"
              disabled={!activeSpaceId}
              onClick={openCreateBuilder}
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
            <WorkflowRail
              workflows={wf.workflows}
              selectedWorkflowId={wf.selectedWorkflowId}
              runs={wf.runs}
              onSelectWorkflow={wf.setSelectedWorkflowId}
              onCreateWorkflow={openCreateBuilder}
            />

            <WorkflowDagCanvas
              workflow={wf.selectedWorkflow}
              activeRunDetail={wf.activeDagRunDetail}
              busy={wfBusy}
              onToggleEnabled={(checked) => {
                if (!wf.selectedWorkflow) return;
                void wf.updateWorkflow(wf.selectedWorkflow.id, {
                  enabled: checked,
                });
              }}
              onEdit={openEditBuilder}
              onDelete={() => {
                if (!wf.selectedWorkflow) return;
                setOverlay({
                  kind: 'delete',
                  workflowId: wf.selectedWorkflow.id,
                  workflowName: wf.selectedWorkflow.name,
                });
              }}
              onInspectRunStep={(stepKey) => void handleOpenLedger(stepKey)}
            />
          </div>
        )}
      </div>

      <WorkflowLedgerSheet
        open={ledger.open}
        onOpenChange={(open) =>
          setLedger((prev) => ({
            open,
            focusedStepKey: open ? prev.focusedStepKey : null,
          }))
        }
        workflow={wf.selectedWorkflow}
        runs={wf.runs}
        selectedRunDetail={wf.selectedRunDetail}
        focusedStepKey={ledger.focusedStepKey}
        busy={wfBusy}
        phase={wf.phase}
        onSelectRun={(runId) => void wf.openRunDetail(runId)}
        onResumeRun={(runId, req) => void wf.resumeRun(runId, req)}
        onCancelRun={(runId) => void wf.cancelRun(runId)}
        onRetryRun={(runId, fromScratch) =>
          void wf.retryRun(runId, { from_scratch: fromScratch })
        }
      />

      <WorkflowBuilderDialog
        draft={overlay.kind === 'builder' ? overlay.draft : null}
        spaceId={activeSpaceId}
        busy={wfBusy}
        onChangeDraft={(next) =>
          setOverlay(next ? { kind: 'builder', draft: next } : { kind: 'none' })
        }
        onCreate={async (req) => {
          await wf.createWorkflow(req);
        }}
        onUpdate={async (id, req) => {
          await wf.updateWorkflow(id, req);
        }}
      />

      <WorkflowRunTriggerDialog
        open={overlay.kind === 'trigger'}
        workflow={wf.selectedWorkflow}
        busy={wfBusy}
        onOpenChange={(open) => {
          if (!open) setOverlay({ kind: 'none' });
        }}
        onTrigger={handleTriggerConfirm}
      />

      <ModalDialog
        open={overlay.kind === 'delete'}
        onOpenChange={(open) => {
          if (!open) setOverlay({ kind: 'none' });
        }}
        title="确认删除工作流"
        description={
          overlay.kind === 'delete'
            ? `永久删除「${overlay.workflowName}」及历史运行记录，不可撤销。`
            : undefined
        }
        footer={
          overlay.kind === 'delete' ? (
            <div className="wf-dialog-footer-actions">
              <button
                type="button"
                className="wf-btn-secondary"
                onClick={() => setOverlay({ kind: 'none' })}
              >
                取消
              </button>
              <button
                type="button"
                className="wf-btn-danger"
                disabled={wfBusy}
                onClick={() => void handleConfirmDelete()}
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
