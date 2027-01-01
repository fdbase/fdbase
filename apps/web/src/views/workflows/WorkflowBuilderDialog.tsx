import { useState, type KeyboardEvent } from 'react';
import { Plus, Sparkles } from 'lucide-react';
import type {
  CreateWorkflowRequest,
  UpdateWorkflowRequest,
  WorkflowTriggerKind,
} from '../../api/workflows';
import type { SpaceId } from '../../api/types';
import { BaseSwitch, ModalDialog, Select } from '../../primitives';
import {
  defaultConfigForKind,
  TRIGGER_KIND_OPTIONS,
} from './workflowConstants';
import {
  formatJsonCompact,
  type StepDraft,
  type WorkflowBuilderDraft,
} from './workflowHelpers';
import { WORKFLOW_STARTER_TEMPLATES } from './workflowTemplates';
import { validateBuilderDraft } from './workflowValidation';
import { WorkflowStepDraftCard } from './WorkflowStepDraftCard';
import { WorkflowTriggerConfigEditor } from './WorkflowTriggerConfigEditor';

export interface WorkflowBuilderDialogProps {
  draft: WorkflowBuilderDraft | null;
  spaceId: SpaceId | null;
  busy: boolean;
  onChangeDraft: (next: WorkflowBuilderDraft | null) => void;
  onCreate: (req: CreateWorkflowRequest) => Promise<void>;
  onUpdate: (workflowId: string, req: UpdateWorkflowRequest) => Promise<void>;
}

export function WorkflowBuilderDialog({
  draft,
  spaceId,
  busy,
  onChangeDraft,
  onCreate,
  onUpdate,
}: WorkflowBuilderDialogProps) {
  const [validationError, setValidationError] = useState<string | null>(null);

  const handleClose = () => {
    setValidationError(null);
    onChangeDraft(null);
  };

  const handleEnterSubmit = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === 'Enter') {
      event.preventDefault();
      void handleSubmit();
    }
  };

  const handleSubmit = async () => {
    if (!draft) return;
    const validated = validateBuilderDraft(draft);
    if (!validated.ok) {
      setValidationError(validated.error);
      return;
    }

    setValidationError(null);
    if (draft.mode === 'create') {
      if (!spaceId) return;
      await onCreate({
        space_id: spaceId,
        name: validated.name,
        description: draft.description.trim() || null,
        trigger_kind: draft.triggerKind,
        trigger_config_json: validated.triggerConfigJson,
        steps: validated.steps,
        enabled: draft.enabled,
        ...(validated.webhookSecret !== undefined
          ? { webhook_secret: validated.webhookSecret }
          : {}),
      });
    } else if (draft.workflowId) {
      await onUpdate(draft.workflowId, {
        name: validated.name,
        description: draft.description.trim(),
        trigger_kind: draft.triggerKind,
        trigger_config_json: validated.triggerConfigJson,
        steps: validated.steps,
        enabled: draft.enabled,
        ...(validated.webhookSecret !== undefined
          ? { webhook_secret: validated.webhookSecret }
          : {}),
      });
    }
    handleClose();
  };

  const updateStepDraft = (
    index: number,
    updater: (prev: StepDraft) => StepDraft,
  ) => {
    if (!draft) return;
    setValidationError(null);
    onChangeDraft({
      ...draft,
      steps: draft.steps.map((s, idx) => (idx === index ? updater(s) : s)),
    });
  };

  const moveStepDraft = (index: number, direction: -1 | 1) => {
    if (!draft) return;
    const target = index + direction;
    if (target < 0 || target >= draft.steps.length) return;
    const next = draft.steps.slice();
    const [moved] = next.splice(index, 1);
    next.splice(target, 0, moved);
    onChangeDraft({ ...draft, steps: next });
  };

  const removeStepDraft = (index: number) => {
    if (!draft || draft.steps.length <= 1) return;
    const removedKey = draft.steps[index]?.step_key;
    onChangeDraft({
      ...draft,
      steps: draft.steps
        .filter((_, idx) => idx !== index)
        .map((s) => ({
          ...s,
          depends_on: s.depends_on.filter((dep) => dep !== removedKey),
        })),
    });
  };

  const addStepDraft = () => {
    if (!draft) return;
    const nextIdx = draft.steps.length + 1;
    let candidateKey = `step_${nextIdx}`;
    const existing = new Set(draft.steps.map((s) => s.step_key));
    let suffix = nextIdx;
    while (existing.has(candidateKey)) {
      suffix += 1;
      candidateKey = `step_${suffix}`;
    }
    const prevKey = draft.steps[draft.steps.length - 1]?.step_key;
    onChangeDraft({
      ...draft,
      steps: [
        ...draft.steps,
        {
          step_key: candidateKey,
          name: `步骤 ${nextIdx}`,
          kind: 'compute',
          depends_on: prevKey ? [prevKey] : [],
          requires_approval: false,
          configText: formatJsonCompact(defaultConfigForKind('compute')),
          editorMode: 'structured',
          whenText: '',
          timeoutSecsText: '',
          maxRetriesText: '',
          continue_on_error: false,
        },
      ],
    });
  };

  const handleTriggerKindChange = (nextKind: WorkflowTriggerKind) => {
    if (!draft) return;
    let nextConfigText = '{}';
    if (nextKind === 'schedule') {
      nextConfigText = formatJsonCompact({
        cron: '0 9 * * *',
        timezone: 'Asia/Shanghai',
      });
    } else if (nextKind === 'event') {
      nextConfigText = formatJsonCompact({
        event_type: 'tables.row.created',
      });
    }
    onChangeDraft({
      ...draft,
      triggerKind: nextKind,
      triggerConfigText: nextConfigText,
    });
  };

  const isEdit = draft?.mode === 'edit';

  return (
    <ModalDialog
      open={draft !== null}
      onOpenChange={(open) => {
        if (!open) handleClose();
      }}
      title={isEdit ? '编辑工作流' : '新建工作流'}
      fit={false}
      className="wf-dialog-wide"
      footer={
        draft ? (
          <div className="wf-dialog-footer-actions">
            <button
              type="button"
              className="wf-btn-secondary"
              onClick={handleClose}
            >
              取消
            </button>
            <button
              type="button"
              className="wf-btn-primary"
              disabled={busy || !draft.name.trim() || draft.steps.length === 0}
              onClick={() => void handleSubmit()}
            >
              {busy
                ? isEdit
                  ? '保存中…'
                  : '创建中…'
                : isEdit
                  ? '保存更改'
                  : '创建工作流'}
            </button>
          </div>
        ) : null
      }
    >
      {draft ? (
        <div className="wf-form">
          {validationError ? (
            <div className="wf-banner-error" role="alert">
              <span>{validationError}</span>
            </div>
          ) : null}

          {!isEdit ? (
            <div className="wf-templates-bar">
              <div className="wf-templates-heading">
                <Sparkles size={13} strokeWidth={1.75} />
                <span>一键套用实用模板</span>
              </div>
              <div className="wf-templates-grid">
                {WORKFLOW_STARTER_TEMPLATES.map((tpl) => (
                  <button
                    key={tpl.id}
                    type="button"
                    className="wf-template-card"
                    onClick={() => {
                      setValidationError(null);
                      onChangeDraft(tpl.build());
                    }}
                  >
                    <span className="wf-template-title">{tpl.label}</span>
                    <span className="wf-template-summary">{tpl.summary}</span>
                  </button>
                ))}
              </div>
            </div>
          ) : null}

          <div className="wf-form-row">
            <label className="wf-field">
              <span className="wf-label">工作流名称</span>
              <input
                type="text"
                className="wf-input"
                placeholder="例如：客户审批入库流水线"
                value={draft.name}
                onChange={(e) =>
                  onChangeDraft({ ...draft, name: e.target.value })
                }
                onKeyDown={handleEnterSubmit}
              />
            </label>

            <label className="wf-field">
              <span className="wf-label">触发方式</span>
              <Select
                ariaLabel="触发方式"
                value={draft.triggerKind}
                onChange={(val) =>
                  handleTriggerKindChange(val as WorkflowTriggerKind)
                }
                options={TRIGGER_KIND_OPTIONS}
              />
            </label>
          </div>

          <div className="wf-form-row">
            <label className="wf-field">
              <span className="wf-label">描述（可选）</span>
              <input
                type="text"
                className="wf-input"
                placeholder="说明该工作流的业务目标与输入输出约定"
                value={draft.description}
                onChange={(e) =>
                  onChangeDraft({ ...draft, description: e.target.value })
                }
                onKeyDown={handleEnterSubmit}
              />
            </label>

            <div className="wf-field">
              <span className="wf-label">启用状态</span>
              <div className="wf-switch-inline">
                <BaseSwitch
                  ariaLabel="启用工作流"
                  checked={draft.enabled}
                  onCheckedChange={(checked) =>
                    onChangeDraft({ ...draft, enabled: checked })
                  }
                />
                <span className="wf-switch-hint">
                  {draft.enabled ? '创建/保存后立即生效' : '保存为停用状态'}
                </span>
              </div>
            </div>
          </div>

          <WorkflowTriggerConfigEditor
            mode={draft.mode}
            workflowId={draft.workflowId}
            triggerKind={draft.triggerKind}
            triggerConfigText={draft.triggerConfigText}
            hasWebhookSecret={draft.hasWebhookSecret}
            webhookSecretAction={draft.webhookSecretAction}
            webhookSecretValue={draft.webhookSecretValue}
            onChangeTriggerConfigText={(next) =>
              onChangeDraft({ ...draft, triggerConfigText: next })
            }
            onChangeWebhookSecret={(action, value) =>
              onChangeDraft({
                ...draft,
                webhookSecretAction: action,
                webhookSecretValue: value,
              })
            }
          />

          <div className="wf-steps-editor">
            <div className="wf-steps-editor-header">
              <span className="wf-label">
                DAG 步骤编排（
                <span className="tabular-nums">{draft.steps.length}</span> 步）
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

            {draft.steps.map((step, index) => {
              const availableDepKeys = draft.steps
                .filter((_, idx) => idx !== index)
                .map((s) => s.step_key.trim())
                .filter((k) => k.length > 0);

              return (
                <WorkflowStepDraftCard
                  key={index}
                  step={step}
                  index={index}
                  totalSteps={draft.steps.length}
                  availableDepKeys={availableDepKeys}
                  onChange={(updater) => updateStepDraft(index, updater)}
                  onMove={(dir) => moveStepDraft(index, dir)}
                  onRemove={() => removeStepDraft(index)}
                />
              );
            })}
          </div>
        </div>
      ) : null}
    </ModalDialog>
  );
}
