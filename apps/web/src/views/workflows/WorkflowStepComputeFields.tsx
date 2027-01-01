import type { KeyboardEvent } from 'react';
import { Select } from '../../primitives';
import { COMPUTE_OP_OPTIONS } from './workflowConstants';
import { formatJsonCompact, parseScalarValue } from './workflowHelpers';

export interface WorkflowStepComputeFieldsProps {
  stepIndex: number;
  cfg: Record<string, unknown>;
  patchConfig: (patch: Record<string, unknown>) => void;
  onReplaceConfig: (next: string) => void;
  guardEnter: (event: KeyboardEvent<HTMLInputElement>) => void;
}

export function WorkflowStepComputeFields({
  stepIndex,
  cfg,
  patchConfig,
  onReplaceConfig,
  guardEnter,
}: WorkflowStepComputeFieldsProps) {
  const operation =
    typeof cfg.operation === 'string' ? cfg.operation : 'template';
  const isBinaryMath =
    operation === 'add' ||
    operation === 'subtract' ||
    operation === 'multiply' ||
    operation === 'divide';

  return (
    <div className="wf-structured-grid">
      <label className="wf-field">
        <span className="wf-label">计算操作 (operation)</span>
        <Select
          ariaLabel={`节点 ${stepIndex + 1} 计算操作`}
          value={operation}
          onChange={(val) => {
            if (val === 'template') {
              onReplaceConfig(
                formatJsonCompact({
                  operation: 'template',
                  template:
                    typeof cfg.template === 'string'
                      ? cfg.template
                      : '{{input.source}}',
                }),
              );
            } else if (
              val === 'add' ||
              val === 'subtract' ||
              val === 'multiply' ||
              val === 'divide'
            ) {
              onReplaceConfig(
                formatJsonCompact({
                  operation: val,
                  lhs: cfg.lhs ?? '{{input.a}}',
                  rhs: cfg.rhs ?? 1,
                }),
              );
            } else if (val === 'round') {
              onReplaceConfig(
                formatJsonCompact({
                  operation: 'round',
                  value: cfg.value ?? '{{input.amount}}',
                  precision: cfg.precision ?? 2,
                }),
              );
            } else if (val === 'concat') {
              onReplaceConfig(
                formatJsonCompact({
                  operation: 'concat',
                  separator:
                    typeof cfg.separator === 'string' ? cfg.separator : ' ',
                  values: Array.isArray(cfg.values)
                    ? cfg.values
                    : ['{{input.first}}', '{{input.second}}'],
                }),
              );
            } else if (val === 'json_extract') {
              onReplaceConfig(
                formatJsonCompact({
                  operation: 'json_extract',
                  path: typeof cfg.path === 'string' ? cfg.path : 'input.data',
                }),
              );
            } else {
              patchConfig({ operation: val });
            }
          }}
          options={COMPUTE_OP_OPTIONS}
        />
      </label>

      {operation === 'template' ? (
        <label className="wf-field">
          <span className="wf-label">模板内容 (template)</span>
          <input
            type="text"
            className="wf-input wf-mono-input"
            placeholder="支持 {{input.field}} 与 {{steps.step_1.result}}"
            value={typeof cfg.template === 'string' ? cfg.template : ''}
            onChange={(e) =>
              patchConfig({ operation: 'template', template: e.target.value })
            }
            onKeyDown={guardEnter}
          />
        </label>
      ) : null}

      {isBinaryMath ? (
        <div className="wf-form-row">
          <label className="wf-field">
            <span className="wf-label">左操作数 (lhs)</span>
            <input
              type="text"
              className="wf-input wf-mono-input"
              value={cfg.lhs !== undefined ? String(cfg.lhs) : ''}
              onChange={(e) =>
                patchConfig({
                  operation,
                  lhs: parseScalarValue(e.target.value),
                })
              }
              onKeyDown={guardEnter}
            />
          </label>
          <label className="wf-field">
            <span className="wf-label">右操作数 (rhs)</span>
            <input
              type="text"
              className="wf-input wf-mono-input"
              value={cfg.rhs !== undefined ? String(cfg.rhs) : ''}
              onChange={(e) =>
                patchConfig({
                  operation,
                  rhs: parseScalarValue(e.target.value),
                })
              }
              onKeyDown={guardEnter}
            />
          </label>
        </div>
      ) : null}

      {operation === 'round' ? (
        <div className="wf-form-row">
          <label className="wf-field">
            <span className="wf-label">数值 (value)</span>
            <input
              type="text"
              className="wf-input wf-mono-input"
              value={cfg.value !== undefined ? String(cfg.value) : ''}
              onChange={(e) =>
                patchConfig({
                  operation: 'round',
                  value: parseScalarValue(e.target.value),
                })
              }
              onKeyDown={guardEnter}
            />
          </label>
          <label className="wf-field">
            <span className="wf-label">保留小数位 (precision)</span>
            <input
              type="number"
              min={0}
              max={12}
              className="wf-input wf-mono-input"
              value={typeof cfg.precision === 'number' ? cfg.precision : 0}
              onChange={(e) =>
                patchConfig({
                  operation: 'round',
                  precision: Number(e.target.value) || 0,
                })
              }
              onKeyDown={guardEnter}
            />
          </label>
        </div>
      ) : null}

      {operation === 'json_extract' ? (
        <label className="wf-field">
          <span className="wf-label">提取路径 (path)</span>
          <input
            type="text"
            className="wf-input wf-mono-input"
            placeholder="例如：input.payload.id 或 steps.step_1.result"
            value={typeof cfg.path === 'string' ? cfg.path : ''}
            onChange={(e) =>
              patchConfig({ operation: 'json_extract', path: e.target.value })
            }
            onKeyDown={guardEnter}
          />
        </label>
      ) : null}
    </div>
  );
}
