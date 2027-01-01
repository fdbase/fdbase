import { Check } from 'lucide-react';
import type { StrongFieldType, TableFieldView } from '../../api/types';
import {
  resolveStrongFieldType,
  type FieldOptionsDraftPatch,
} from '../../hooks/tables/tableContract';
import { Select } from '../../primitives';

export interface TableFieldAdvancedOptionsProps {
  strongType: StrongFieldType;
  optionsPatch: FieldOptionsDraftPatch;
  existingFields: readonly TableFieldView[];
  disabled: boolean;
  composingRef: { current: boolean };
  onChangePatch: (patch: FieldOptionsDraftPatch) => void;
}

const BUTTON_ACTION_OPTIONS = [
  { value: 'open_url', label: '打开链接模板' },
  { value: 'workflow', label: '触发工作流' },
  { value: 'webhook', label: '调用 Webhook' },
  { value: 'ai_fill', label: '触发 AI 填充字段' },
];

const AI_FORMAT_OPTIONS = [
  { value: 'text', label: '纯文本 (text)' },
  { value: 'json', label: '结构化 JSON (json)' },
  { value: 'select', label: '分类标签 (select)' },
];

const ROLLUP_AGG_OPTIONS = [
  { value: 'count', label: '计数 (count)' },
  { value: 'sum', label: '求和 (sum)' },
  { value: 'avg', label: '平均 (avg)' },
  { value: 'min', label: '最小 (min)' },
  { value: 'max', label: '最大 (max)' },
];

export function TableFieldAdvancedOptions({
  strongType,
  optionsPatch,
  existingFields,
  disabled,
  composingRef,
  onChangePatch,
}: TableFieldAdvancedOptionsProps) {
  const relationFields = existingFields.filter((f) => {
    const s = resolveStrongFieldType(f);
    return s === 'relation' || s === 'bi_relation';
  });

  if (strongType === 'lookup' || strongType === 'rollup') {
    return (
      <>
        <div className="roster-dialog-field">
          <label className="roster-dialog-label">关联字段</label>
          {relationFields.length > 0 ? (
            <Select
              ariaLabel="关联字段"
              value={optionsPatch.relation_field ?? ''}
              onChange={(v) => onChangePatch({ relation_field: v })}
              options={[
                { value: '', label: '选择关联列…' },
                ...relationFields.map((f) => ({ value: f.key, label: f.name })),
              ]}
              disabled={disabled}
            />
          ) : (
            <input
              type="text"
              className="roster-dialog-input"
              value={optionsPatch.relation_field ?? ''}
              placeholder="输入本表的关联字段 Key"
              onChange={(e) => onChangePatch({ relation_field: e.target.value })}
              disabled={disabled}
            />
          )}
        </div>
        <div className="roster-dialog-field">
          <label htmlFor="tbl-opt-tfield" className="roster-dialog-label">
            引用目标字段 Key
          </label>
          <input
            id="tbl-opt-tfield"
            type="text"
            className="roster-dialog-input"
            value={optionsPatch.target_field ?? ''}
            placeholder="例如：amount 或 status"
            onChange={(e) => onChangePatch({ target_field: e.target.value })}
            disabled={disabled}
          />
        </div>
        {strongType === 'rollup' ? (
          <div className="roster-dialog-field">
            <label className="roster-dialog-label">汇总方式</label>
            <Select
              ariaLabel="汇总方式"
              value={optionsPatch.agg ?? 'count'}
              onChange={(v) => onChangePatch({ agg: v })}
              options={ROLLUP_AGG_OPTIONS}
              disabled={disabled}
            />
          </div>
        ) : null}
      </>
    );
  }

  if (strongType === 'formula') {
    return (
      <div className="roster-dialog-field">
        <label htmlFor="tbl-opt-expr" className="roster-dialog-label">
          公式表达式
        </label>
        <input
          id="tbl-opt-expr"
          type="text"
          className="roster-dialog-input tfc-mono-input"
          value={optionsPatch.expression ?? ''}
          placeholder="例如：price * quantity"
          onChange={(e) => onChangePatch({ expression: e.target.value })}
          disabled={disabled}
        />
      </div>
    );
  }

  if (strongType === 'auto_number') {
    return (
      <>
        <div className="tfc-opt-grid-2">
          <div className="roster-dialog-field">
            <label htmlFor="tbl-opt-prefix" className="roster-dialog-label">前缀</label>
            <input
              id="tbl-opt-prefix"
              type="text"
              className="roster-dialog-input"
              value={optionsPatch.prefix ?? ''}
              placeholder="例如：TASK-"
              onChange={(e) => onChangePatch({ prefix: e.target.value })}
              disabled={disabled}
            />
          </div>
          <div className="roster-dialog-field">
            <label htmlFor="tbl-opt-suffix" className="roster-dialog-label">后缀</label>
            <input
              id="tbl-opt-suffix"
              type="text"
              className="roster-dialog-input"
              value={optionsPatch.suffix ?? ''}
              placeholder="可选"
              onChange={(e) => onChangePatch({ suffix: e.target.value })}
              disabled={disabled}
            />
          </div>
        </div>
        <div className="tfc-opt-grid-2">
          <div className="roster-dialog-field">
            <label htmlFor="tbl-opt-digits" className="roster-dialog-label">流水位数 (1-12)</label>
            <input
              id="tbl-opt-digits"
              type="number"
              min={1}
              max={12}
              className="roster-dialog-input"
              value={String(optionsPatch.digits ?? 4)}
              onChange={(e) => onChangePatch({ digits: Number(e.target.value) })}
              disabled={disabled}
            />
          </div>
          <label className="tables-dialog-checkbox-row tfc-opt-align-end">
            <input
              type="checkbox"
              checked={Boolean(optionsPatch.include_date)}
              onChange={(e) => onChangePatch({ include_date: e.target.checked })}
              disabled={disabled}
            />
            <span>包含创建日期 (YYYYMMDD)</span>
          </label>
        </div>
      </>
    );
  }

  if (strongType === 'button') {
    const actionType = optionsPatch.action_type ?? 'open_url';
    return (
      <>
        <div className="tfc-opt-grid-2">
          <div className="roster-dialog-field">
            <label htmlFor="tbl-opt-btnlabel" className="roster-dialog-label">按钮文案</label>
            <input
              id="tbl-opt-btnlabel"
              type="text"
              className="roster-dialog-input"
              value={optionsPatch.label ?? ''}
              placeholder="例如：打开工单 / 生成摘要"
              onChange={(e) => onChangePatch({ label: e.target.value })}
              onCompositionStart={() => { composingRef.current = true; }}
              onCompositionEnd={() => { composingRef.current = false; }}
              disabled={disabled}
            />
          </div>
          <div className="roster-dialog-field">
            <label className="roster-dialog-label">点击动作</label>
            <Select
              ariaLabel="按钮点击动作"
              value={actionType}
              onChange={(v) => onChangePatch({ action_type: v })}
              options={BUTTON_ACTION_OPTIONS}
              disabled={disabled}
            />
          </div>
        </div>
        {actionType === 'open_url' ? (
          <div className="roster-dialog-field">
            <label htmlFor="tbl-opt-urltpl" className="roster-dialog-label">
              链接模板（支持 {'{{field_key}}'}）
            </label>
            <input
              id="tbl-opt-urltpl"
              type="text"
              className="roster-dialog-input tfc-mono-input"
              value={optionsPatch.url_template ?? ''}
              placeholder="https://example.com/item/{{title}}"
              onChange={(e) => onChangePatch({ url_template: e.target.value })}
              disabled={disabled}
            />
          </div>
        ) : actionType === 'webhook' ? (
          <div className="roster-dialog-field">
            <label htmlFor="tbl-opt-webhook" className="roster-dialog-label">Webhook URL</label>
            <input
              id="tbl-opt-webhook"
              type="url"
              className="roster-dialog-input tfc-mono-input"
              value={optionsPatch.webhook_url ?? ''}
              placeholder="https://hooks.example.com/trigger"
              onChange={(e) => onChangePatch({ webhook_url: e.target.value })}
              disabled={disabled}
            />
          </div>
        ) : actionType === 'workflow' ? (
          <div className="roster-dialog-field">
            <label htmlFor="tbl-opt-wf" className="roster-dialog-label">工作流 ID</label>
            <input
              id="tbl-opt-wf"
              type="text"
              className="roster-dialog-input tfc-mono-input"
              value={optionsPatch.workflow_id ?? ''}
              placeholder="输入目标 Workflow UUID"
              onChange={(e) => onChangePatch({ workflow_id: e.target.value })}
              disabled={disabled}
            />
          </div>
        ) : (
          <div className="roster-dialog-field">
            <label htmlFor="tbl-opt-targetai" className="roster-dialog-label">目标 AI 字段 Key</label>
            <input
              id="tbl-opt-targetai"
              type="text"
              className="roster-dialog-input"
              value={optionsPatch.target_field_key ?? ''}
              placeholder="输入要填充的 AI 字段 Key"
              onChange={(e) => onChangePatch({ target_field_key: e.target.value })}
              disabled={disabled}
            />
          </div>
        )}
      </>
    );
  }

  if (strongType === 'ai_field') {
    const selectedSources = optionsPatch.source_fields ?? [];
    return (
      <>
        <div className="roster-dialog-field">
          <label htmlFor="tbl-opt-prompt" className="roster-dialog-label">AI 提示词 (Prompt)</label>
          <textarea
            id="tbl-opt-prompt"
            className="tables-dialog-textarea tfc-prompt-area"
            value={optionsPatch.prompt ?? ''}
            placeholder="例如：根据客户描述提炼核心需求摘要，控制在 30 字以内"
            onChange={(e) => onChangePatch({ prompt: e.target.value })}
            onCompositionStart={() => { composingRef.current = true; }}
            onCompositionEnd={() => { composingRef.current = false; }}
            disabled={disabled}
          />
        </div>
        {existingFields.length > 0 ? (
          <div className="roster-dialog-field">
            <span className="roster-dialog-label">参考源字段（可选）</span>
            <div className="rpd-multiselect-grid">
              {existingFields.map((f) => {
                const active = selectedSources.includes(f.key);
                return (
                  <button
                    key={f.id}
                    type="button"
                    disabled={disabled}
                    className={`rpd-choice-chip${active ? ' is-selected' : ''}`}
                    onClick={() => {
                      const next = active
                        ? selectedSources.filter((k) => k !== f.key)
                        : [...selectedSources, f.key];
                      onChangePatch({ source_fields: next });
                    }}
                  >
                    {active ? <Check size={11} strokeWidth={2.2} /> : null}
                    <span>{f.name}</span>
                  </button>
                );
              })}
            </div>
          </div>
        ) : null}
        <div className="tfc-opt-grid-2">
          <div className="roster-dialog-field">
            <label className="roster-dialog-label">输出格式</label>
            <Select
              ariaLabel="AI 输出格式"
              value={optionsPatch.output_format ?? 'text'}
              onChange={(v) => onChangePatch({ output_format: v })}
              options={AI_FORMAT_OPTIONS}
              disabled={disabled}
            />
          </div>
          <label className="tables-dialog-checkbox-row tfc-opt-align-end">
            <input
              type="checkbox"
              checked={Boolean(optionsPatch.auto_run)}
              onChange={(e) => onChangePatch({ auto_run: e.target.checked })}
              disabled={disabled}
            />
            <span>新增/更新时自动触发</span>
          </label>
        </div>
      </>
    );
  }

  return null;
}
