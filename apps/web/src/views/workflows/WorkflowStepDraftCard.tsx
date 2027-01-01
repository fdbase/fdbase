import type { KeyboardEvent } from 'react';
import { ArrowDown, ArrowUp, Shield, Trash2 } from 'lucide-react';
import type { WorkflowStepKind } from '../../api/workflows';
import { BaseSwitch, Select } from '../../primitives';
import { defaultConfigForKind, STEP_KIND_OPTIONS } from './workflowConstants';
import {
  formatJsonCompact,
  parseJsonStrict,
  type StepDraft,
} from './workflowHelpers';
import { WorkflowStepStructuredFields } from './WorkflowStepStructuredFields';

export interface WorkflowStepDraftCardProps {
  step: StepDraft;
  index: number;
  totalSteps: number;
  availableDepKeys: string[];
  onChange: (updater: (prev: StepDraft) => StepDraft) => void;
  onMove: (direction: -1 | 1) => void;
  onRemove: () => void;
}

export function WorkflowStepDraftCard({
  step,
  index,
  totalSteps,
  availableDepKeys,
  onChange,
  onMove,
  onRemove,
}: WorkflowStepDraftCardProps) {
  const configParsed = parseJsonStrict(step.configText);
  const whenParsed = step.whenText.trim()
    ? parseJsonStrict(step.whenText, false)
    : { ok: true as const, value: undefined };

  const guardEnter = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === 'Enter') {
      event.preventDefault();
    }
  };

  const toggleDependency = (depKey: string) => {
    onChange((prev) => {
      const exists = prev.depends_on.includes(depKey);
      return {
        ...prev,
        depends_on: exists
          ? prev.depends_on.filter((item) => item !== depKey)
          : [...prev.depends_on, depKey],
      };
    });
  };

  const applyBranchWhenPreset = (branch: string) => {
    const parentStep =
      step.depends_on[step.depends_on.length - 1] ?? availableDepKeys[0] ?? 'check';
    onChange((prev) => ({
      ...prev,
      whenText: formatJsonCompact({ step: parentStep, branch }),
    }));
  };

  return (
    <div className="wf-step-draft-card">
      <div className="wf-step-draft-header">
        <div className="wf-step-identity">
          <span className="wf-step-index tabular-nums">#{index + 1}</span>
          {step.requires_approval ? (
            <span className="wf-hitl-badge">
              <Shield size={10} strokeWidth={2} />
              <span>人工审批</span>
            </span>
          ) : null}
        </div>
        <div className="wf-step-draft-tools">
          <button
            type="button"
            className="wf-mini-btn"
            aria-label="上移节点"
            disabled={index === 0}
            onClick={() => onMove(-1)}
          >
            <ArrowUp size={12} strokeWidth={1.75} />
          </button>
          <button
            type="button"
            className="wf-mini-btn"
            aria-label="下移节点"
            disabled={index === totalSteps - 1}
            onClick={() => onMove(1)}
          >
            <ArrowDown size={12} strokeWidth={1.75} />
          </button>
          <button
            type="button"
            className="wf-mini-btn"
            aria-label="移除节点"
            disabled={totalSteps <= 1}
            onClick={onRemove}
          >
            <Trash2 size={12} strokeWidth={1.75} />
          </button>
        </div>
      </div>

      <div className="wf-form-row">
        <label className="wf-field">
          <span className="wf-label">节点标识 (step_key)</span>
          <input
            type="text"
            className="wf-input wf-mono-input"
            value={step.step_key}
            onChange={(e) =>
              onChange((prev) => ({ ...prev, step_key: e.target.value }))
            }
            onKeyDown={guardEnter}
          />
        </label>

        <label className="wf-field">
          <span className="wf-label">节点名称</span>
          <input
            type="text"
            className="wf-input"
            value={step.name}
            onChange={(e) =>
              onChange((prev) => ({ ...prev, name: e.target.value }))
            }
            onKeyDown={guardEnter}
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
              onChange((prev) => ({
                ...prev,
                kind: nextKind,
                requires_approval:
                  nextKind === 'write_action' ? true : prev.requires_approval,
                configText: formatJsonCompact(defaultConfigForKind(nextKind)),
              }));
            }}
            options={STEP_KIND_OPTIONS}
          />
        </label>

        <div className="wf-field">
          <span className="wf-label">人工审批门控 (requires_approval)</span>
          <div className="wf-switch-inline">
            <BaseSwitch
              ariaLabel={`节点 ${index + 1} 启用人工审批`}
              checked={step.requires_approval}
              onCheckedChange={(checked) =>
                onChange((prev) => ({ ...prev, requires_approval: checked }))
              }
            />
            <span className="wf-switch-hint">
              {step.requires_approval ? '执行前挂起并等待人工审批' : '自动执行'}
            </span>
          </div>
        </div>
      </div>

      {/* Interactive depends_on chips */}
      <div className="wf-field">
        <span className="wf-label">上游依赖节点 (depends_on)</span>
        {availableDepKeys.length === 0 ? (
          <p className="wf-field-hint">添加更多节点后可在此勾选上游依赖关系。</p>
        ) : (
          <div className="wf-chip-group">
            {availableDepKeys.map((depKey) => {
              const active = step.depends_on.includes(depKey);
              return (
                <button
                  key={depKey}
                  type="button"
                  className={`wf-chip-btn wf-mono-inline${active ? ' is-active' : ''}`}
                  onClick={() => toggleDependency(depKey)}
                >
                  {depKey}
                </button>
              );
            })}
          </div>
        )}
      </div>

      {/* Structured vs Raw JSON config */}
      <div className="wf-field">
        <div className="wf-field-header-row">
          <span className="wf-label">节点配置 (config_json)</span>
          <div className="wf-segmented">
            <button
              type="button"
              className={`wf-seg-btn${step.editorMode === 'structured' ? ' is-active' : ''}`}
              onClick={() =>
                onChange((prev) => ({ ...prev, editorMode: 'structured' }))
              }
            >
              结构化配置
            </button>
            <button
              type="button"
              className={`wf-seg-btn${step.editorMode === 'raw' ? ' is-active' : ''}`}
              onClick={() =>
                onChange((prev) => ({ ...prev, editorMode: 'raw' }))
              }
            >
              原始 JSON
            </button>
          </div>
        </div>

        {step.editorMode === 'structured' ? (
          <WorkflowStepStructuredFields
            stepIndex={index}
            kind={step.kind}
            configText={step.configText}
            onChangeConfigText={(next) =>
              onChange((prev) => ({ ...prev, configText: next }))
            }
          />
        ) : (
          <textarea
            className="wf-textarea wf-mono-input"
            aria-label={`节点 ${index + 1} 原始 JSON 配置`}
            value={step.configText}
            onChange={(e) =>
              onChange((prev) => ({ ...prev, configText: e.target.value }))
            }
          />
        )}

        {!configParsed.ok ? (
          <p className="wf-field-error" role="alert">
            {configParsed.error}
          </p>
        ) : null}
      </div>

      {/* Branch guard (when) */}
      <div className="wf-field">
        <div className="wf-field-header-row">
          <span className="wf-label">分支执行条件 (when，可选 JSON)</span>
          <div className="wf-chip-group">
            <button
              type="button"
              className="wf-chip-btn"
              onClick={() => applyBranchWhenPreset('true')}
            >
              上游分支 = true
            </button>
            <button
              type="button"
              className="wf-chip-btn"
              onClick={() => applyBranchWhenPreset('false')}
            >
              上游分支 = false
            </button>
            {step.whenText.trim() ? (
              <button
                type="button"
                className="wf-chip-btn"
                onClick={() => onChange((prev) => ({ ...prev, whenText: '' }))}
              >
                清除条件
              </button>
            ) : null}
          </div>
        </div>
        <input
          type="text"
          className="wf-input wf-mono-input"
          placeholder='留空则始终执行；如 {"step": "check", "branch": "true"}'
          value={step.whenText}
          onChange={(e) =>
            onChange((prev) => ({ ...prev, whenText: e.target.value }))
          }
          onKeyDown={guardEnter}
        />
        {!whenParsed.ok ? (
          <p className="wf-field-error" role="alert">
            when {whenParsed.error}
          </p>
        ) : null}
      </div>

      {/* Execution Policy */}
      <div className="wf-form-row-3">
        <label className="wf-field">
          <span className="wf-label">超时秒数 (1–3600)</span>
          <input
            type="number"
            min={1}
            max={3600}
            className="wf-input wf-mono-input"
            placeholder="默认 120"
            value={step.timeoutSecsText}
            onChange={(e) =>
              onChange((prev) => ({ ...prev, timeoutSecsText: e.target.value }))
            }
            onKeyDown={guardEnter}
          />
        </label>

        <label className="wf-field">
          <span className="wf-label">自动重试次数 (0–5)</span>
          <input
            type="number"
            min={0}
            max={5}
            className="wf-input wf-mono-input"
            placeholder="默认 0"
            value={step.maxRetriesText}
            onChange={(e) =>
              onChange((prev) => ({ ...prev, maxRetriesText: e.target.value }))
            }
            onKeyDown={guardEnter}
          />
        </label>

        <div className="wf-field">
          <span className="wf-label">失败/跳过时继续</span>
          <div className="wf-switch-inline">
            <BaseSwitch
              ariaLabel={`节点 ${index + 1} 容错继续`}
              checked={step.continue_on_error}
              onCheckedChange={(checked) =>
                onChange((prev) => ({ ...prev, continue_on_error: checked }))
              }
            />
            <span className="wf-switch-hint">
              {step.continue_on_error ? '已开启' : '关闭'}
            </span>
          </div>
        </div>
      </div>
    </div>
  );
}
