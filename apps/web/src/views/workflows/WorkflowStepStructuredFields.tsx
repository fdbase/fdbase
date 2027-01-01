import type { KeyboardEvent } from 'react';
import type { WorkflowStepKind } from '../../api/workflows';
import { Select } from '../../primitives';
import {
  CONDITION_OP_OPTIONS,
  CONDITION_OPERATORS,
  HTTP_METHOD_OPTIONS,
  NOTIFY_CHANNEL_OPTIONS,
  TOOL_CALL_PRESETS,
  WRITE_ACTION_PRESETS,
  type ConditionOperator,
} from './workflowConstants';
import {
  asRecord,
  formatJsonCompact,
  parseJsonStrict,
  parseScalarValue,
} from './workflowHelpers';
import { WorkflowStepComputeFields } from './WorkflowStepComputeFields';

export interface WorkflowStepStructuredFieldsProps {
  stepIndex: number;
  kind: WorkflowStepKind;
  configText: string;
  onChangeConfigText: (next: string) => void;
}

function parseConditionOp(cfg: Record<string, unknown>): {
  op: ConditionOperator;
  rawValue: unknown;
} {
  for (const candidate of CONDITION_OPERATORS) {
    if (candidate in cfg) {
      return { op: candidate, rawValue: cfg[candidate] };
    }
  }
  return { op: 'eq', rawValue: '' };
}

export function WorkflowStepStructuredFields({
  stepIndex,
  kind,
  configText,
  onChangeConfigText,
}: WorkflowStepStructuredFieldsProps) {
  const parsed = parseJsonStrict(configText);
  const cfg = parsed.ok ? asRecord(parsed.value) : {};

  const patchConfig = (patch: Record<string, unknown>) => {
    const next: Record<string, unknown> = { ...cfg, ...patch };
    for (const [k, v] of Object.entries(next)) {
      if (v === undefined) delete next[k];
    }
    onChangeConfigText(formatJsonCompact(next));
  };

  const guardEnter = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === 'Enter') {
      event.preventDefault();
    }
  };

  if (!parsed.ok) {
    return (
      <p className="wf-field-error" role="alert">
        {parsed.error}（请切换至“原始 JSON”模式修正）
      </p>
    );
  }

  if (kind === 'compute') {
    return (
      <WorkflowStepComputeFields
        stepIndex={stepIndex}
        cfg={cfg}
        patchConfig={patchConfig}
        onReplaceConfig={onChangeConfigText}
        guardEnter={guardEnter}
      />
    );
  }

  if (kind === 'condition') {
    const { op, rawValue } = parseConditionOp(cfg);
    const valueStr =
      typeof rawValue === 'string'
        ? rawValue
        : rawValue === undefined
          ? ''
          : JSON.stringify(rawValue);

    const setConditionOp = (nextOp: ConditionOperator, nextVal: unknown) => {
      const cleaned: Record<string, unknown> = { ...cfg };
      for (const candidate of CONDITION_OPERATORS) {
        delete cleaned[candidate];
      }
      cleaned[nextOp] = nextVal;
      onChangeConfigText(formatJsonCompact(cleaned));
    };

    return (
      <div className="wf-structured-grid">
        <div className="wf-form-row">
          <label className="wf-field">
            <span className="wf-label">判断字段 (field)</span>
            <input
              type="text"
              className="wf-input wf-mono-input"
              placeholder="例如：input.amount 或 steps.calc.result"
              value={typeof cfg.field === 'string' ? cfg.field : ''}
              onChange={(e) => patchConfig({ field: e.target.value })}
              onKeyDown={guardEnter}
            />
          </label>
          <label className="wf-field">
            <span className="wf-label">比较运算符</span>
            <Select
              ariaLabel={`节点 ${stepIndex + 1} 条件运算符`}
              value={op}
              onChange={(val) =>
                setConditionOp(
                  val as ConditionOperator,
                  val === 'exists' ? true : (rawValue ?? ''),
                )
              }
              options={CONDITION_OP_OPTIONS}
            />
          </label>
        </div>

        <div className="wf-form-row-3">
          <label className="wf-field">
            <span className="wf-label">目标值</span>
            <input
              type="text"
              className="wf-input wf-mono-input"
              placeholder={
                op === 'exists' ? 'true / false' : '数字、文本或 JSON 数组'
              }
              value={valueStr}
              onChange={(e) =>
                setConditionOp(op, parseScalarValue(e.target.value))
              }
              onKeyDown={guardEnter}
            />
          </label>
          <label className="wf-field">
            <span className="wf-label">命中分支名 (true_branch)</span>
            <input
              type="text"
              className="wf-input wf-mono-input"
              placeholder="true"
              value={
                typeof cfg.true_branch === 'string' ? cfg.true_branch : 'true'
              }
              onChange={(e) => patchConfig({ true_branch: e.target.value })}
              onKeyDown={guardEnter}
            />
          </label>
          <label className="wf-field">
            <span className="wf-label">未命中分支名 (false_branch)</span>
            <input
              type="text"
              className="wf-input wf-mono-input"
              placeholder="false"
              value={
                typeof cfg.false_branch === 'string'
                  ? cfg.false_branch
                  : 'false'
              }
              onChange={(e) => patchConfig({ false_branch: e.target.value })}
              onKeyDown={guardEnter}
            />
          </label>
        </div>
      </div>
    );
  }

  if (kind === 'write_action') {
    const action = typeof cfg.action === 'string' ? cfg.action : 'ledger.post';
    return (
      <div className="wf-structured-grid">
        <div className="wf-form-row">
          <label className="wf-field">
            <span className="wf-label">写入动作 (action)</span>
            <input
              type="text"
              className="wf-input wf-mono-input"
              placeholder="例如：tables.create_record 或 ledger.post"
              value={action}
              onChange={(e) => patchConfig({ action: e.target.value })}
              onKeyDown={guardEnter}
            />
          </label>
          <label className="wf-field">
            <span className="wf-label">快速选择预设动作</span>
            <Select
              ariaLabel={`节点 ${stepIndex + 1} 写入动作预设`}
              value={
                WRITE_ACTION_PRESETS.some((p) => p.value === action)
                  ? action
                  : ''
              }
              placeholder="选择内置写入动作"
              onChange={(val) => {
                if (val) patchConfig({ action: val });
              }}
              options={WRITE_ACTION_PRESETS}
            />
          </label>
        </div>
      </div>
    );
  }

  if (kind === 'notify') {
    const channel = typeof cfg.channel === 'string' ? cfg.channel : 'in_app';
    return (
      <div className="wf-structured-grid">
        <div className="wf-form-row">
          <label className="wf-field">
            <span className="wf-label">通知渠道 (channel)</span>
            <Select
              ariaLabel={`节点 ${stepIndex + 1} 通知渠道`}
              value={
                NOTIFY_CHANNEL_OPTIONS.some((o) => o.value === channel)
                  ? channel
                  : 'in_app'
              }
              onChange={(val) => patchConfig({ channel: val })}
              options={NOTIFY_CHANNEL_OPTIONS}
            />
          </label>
          <label className="wf-field">
            <span className="wf-label">消息模板 (message)</span>
            <input
              type="text"
              className="wf-input"
              placeholder="支持 {{input.*}} 与 {{steps.*.result}}"
              value={typeof cfg.message === 'string' ? cfg.message : ''}
              onChange={(e) => patchConfig({ message: e.target.value })}
              onKeyDown={guardEnter}
            />
          </label>
        </div>
      </div>
    );
  }

  if (kind === 'tool_call') {
    const tool = typeof cfg.tool === 'string' ? cfg.tool : '';
    return (
      <div className="wf-structured-grid">
        <div className="wf-form-row">
          <label className="wf-field">
            <span className="wf-label">工具名称 (tool)</span>
            <input
              type="text"
              className="wf-input wf-mono-input"
              placeholder="例如：workspace.search"
              value={tool}
              onChange={(e) => patchConfig({ tool: e.target.value })}
              onKeyDown={guardEnter}
            />
          </label>
          <label className="wf-field">
            <span className="wf-label">常用工具预设</span>
            <Select
              ariaLabel={`节点 ${stepIndex + 1} 工具预设`}
              value={TOOL_CALL_PRESETS.some((p) => p.value === tool) ? tool : ''}
              placeholder="选择内置空间工具"
              onChange={(val) => {
                if (val) patchConfig({ tool: val });
              }}
              options={TOOL_CALL_PRESETS}
            />
          </label>
        </div>
      </div>
    );
  }

  if (kind === 'ai_prompt') {
    return (
      <div className="wf-structured-grid">
        <label className="wf-field">
          <span className="wf-label">提示词模板 (prompt)</span>
          <textarea
            className="wf-textarea"
            placeholder="输入交给 AI 执行的指令，支持 {{input.*}} 与 {{steps.*}}"
            value={typeof cfg.prompt === 'string' ? cfg.prompt : ''}
            onChange={(e) => patchConfig({ prompt: e.target.value })}
          />
        </label>
        <label className="wf-field">
          <span className="wf-label">系统提示词（可选 system_prompt）</span>
          <input
            type="text"
            className="wf-input"
            placeholder="可选角色或输出格式约束"
            value={
              typeof cfg.system_prompt === 'string' ? cfg.system_prompt : ''
            }
            onChange={(e) =>
              patchConfig({
                system_prompt: e.target.value.trim()
                  ? e.target.value
                  : undefined,
              })
            }
            onKeyDown={guardEnter}
          />
        </label>
      </div>
    );
  }

  if (kind === 'http_request') {
    const method = typeof cfg.method === 'string' ? cfg.method : 'POST';
    return (
      <div className="wf-structured-grid">
        <div className="wf-form-row">
          <label className="wf-field">
            <span className="wf-label">请求方法 (method)</span>
            <Select
              ariaLabel={`节点 ${stepIndex + 1} HTTP 方法`}
              value={method}
              onChange={(val) => patchConfig({ method: val })}
              options={HTTP_METHOD_OPTIONS}
            />
          </label>
          <label className="wf-field">
            <span className="wf-label">目标 URL（公网 HTTP/HTTPS）</span>
            <input
              type="text"
              className="wf-input wf-mono-input"
              placeholder="https://api.example.com/hook"
              value={typeof cfg.url === 'string' ? cfg.url : ''}
              onChange={(e) => patchConfig({ url: e.target.value })}
              onKeyDown={guardEnter}
            />
          </label>
        </div>
      </div>
    );
  }

  const seconds =
    typeof cfg.seconds === 'number'
      ? cfg.seconds
      : typeof cfg.delay_secs === 'number'
        ? cfg.delay_secs
        : 5;

  return (
    <div className="wf-structured-grid">
      <label className="wf-field">
        <span className="wf-label">等待秒数 (seconds)</span>
        <input
          type="number"
          min={1}
          max={300}
          className="wf-input wf-mono-input"
          value={seconds}
          onChange={(e) =>
            patchConfig({
              seconds: Math.max(1, Number(e.target.value) || 1),
              delay_secs: undefined,
            })
          }
          onKeyDown={guardEnter}
        />
      </label>
    </div>
  );
}
