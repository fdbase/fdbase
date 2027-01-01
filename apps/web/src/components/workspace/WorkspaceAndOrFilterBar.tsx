/**
 * WorkspaceAndOrFilterBar — Multi-condition AND/OR filter group builder & evaluator
 * for Web `TablesView` (W29 alignment with W21).
 */
import { useRef } from 'react';
import { Plus, Trash2, X } from 'lucide-react';
import type { TableFieldView, TableRecordView } from '../../api/types';
import { Select } from '../../primitives';
import './workspace-polish.css';

export type WebFilterOp = 'and' | 'or';
export type WebConditionOperator =
  | 'contains'
  | 'eq'
  | 'neq'
  | 'gt'
  | 'lt'
  | 'is_empty'
  | 'is_not_empty';

export interface WebFilterCondition {
  id: string;
  fieldKey: string;
  operator: WebConditionOperator;
  value: string;
}

export interface WebFilterGroup {
  op: WebFilterOp;
  conditions: WebFilterCondition[];
}

const OPERATOR_OPTIONS: Array<{ value: WebConditionOperator; label: string }> = [
  { value: 'contains', label: '包含' },
  { value: 'eq', label: '等于' },
  { value: 'neq', label: '不等于' },
  { value: 'gt', label: '大于' },
  { value: 'lt', label: '小于' },
  { value: 'is_empty', label: '为空' },
  { value: 'is_not_empty', label: '非空' },
];

function evaluateCondition(record: TableRecordView, cond: WebFilterCondition): boolean {
  if (!cond.fieldKey) return true;
  const raw = record.data[cond.fieldKey];
  const isEmpty =
    raw === null ||
    raw === undefined ||
    raw === '' ||
    (Array.isArray(raw) && raw.length === 0);

  if (cond.operator === 'is_empty') return isEmpty;
  if (cond.operator === 'is_not_empty') return !isEmpty;

  const target = cond.value.trim();
  if (!target) return true;

  const str = Array.isArray(raw) ? raw.join(', ') : raw == null ? '' : String(raw);
  if (cond.operator === 'contains') {
    return str.toLowerCase().includes(target.toLowerCase());
  }
  if (cond.operator === 'eq') {
    return str.toLowerCase() === target.toLowerCase();
  }
  if (cond.operator === 'neq') {
    return str.toLowerCase() !== target.toLowerCase();
  }
  const numVal = Number(raw);
  const numTarget = Number(target);
  if (Number.isFinite(numVal) && Number.isFinite(numTarget)) {
    return cond.operator === 'gt' ? numVal > numTarget : numVal < numTarget;
  }
  return cond.operator === 'gt' ? str > target : str < target;
}

/** Evaluates a multi-condition AND/OR filter group over table records. */
export function evaluateWebFilterGroup(
  records: readonly TableRecordView[],
  group: WebFilterGroup,
): TableRecordView[] {
  const active = group.conditions.filter(
    (c) =>
      Boolean(c.fieldKey) &&
      (c.operator === 'is_empty' || c.operator === 'is_not_empty' || c.value.trim().length > 0),
  );
  if (active.length === 0) return [...records];
  return records.filter((rec) =>
    group.op === 'and'
      ? active.every((c) => evaluateCondition(rec, c))
      : active.some((c) => evaluateCondition(rec, c)),
  );
}

export interface WorkspaceAndOrFilterBarProps {
  fields: readonly TableFieldView[];
  group: WebFilterGroup;
  onChange: (next: WebFilterGroup) => void;
  onClose: () => void;
}

export function WorkspaceAndOrFilterBar({
  fields,
  group,
  onChange,
  onClose,
}: WorkspaceAndOrFilterBarProps) {
  const composingRef = useRef(false);

  const handleAddCondition = () => {
    const defaultField = fields[0]?.key ?? '';
    const nextCond: WebFilterCondition = {
      id: `flt-${Date.now()}-${group.conditions.length}`,
      fieldKey: defaultField,
      operator: 'contains',
      value: '',
    };
    onChange({ ...group, conditions: [...group.conditions, nextCond] });
  };

  const handleUpdateCondition = (
    id: string,
    patch: Partial<WebFilterCondition>,
  ) => {
    onChange({
      ...group,
      conditions: group.conditions.map((c) => (c.id === id ? { ...c, ...patch } : c)),
    });
  };

  const handleRemoveCondition = (id: string) => {
    onChange({
      ...group,
      conditions: group.conditions.filter((c) => c.id !== id),
    });
  };

  return (
    <div className="ws-filter-bar" data-testid="web-and-or-filter-bar">
      <div className="ws-filter-bar-top">
        <div className="ws-filter-logic" role="radiogroup" aria-label="多条件逻辑">
          <button
            type="button"
            role="radio"
            aria-checked={group.op === 'and'}
            className={`ws-filter-logic-btn${group.op === 'and' ? ' is-active' : ''}`}
            onClick={() => onChange({ ...group, op: 'and' })}
          >
            满足全部 (AND)
          </button>
          <button
            type="button"
            role="radio"
            aria-checked={group.op === 'or'}
            className={`ws-filter-logic-btn${group.op === 'or' ? ' is-active' : ''}`}
            onClick={() => onChange({ ...group, op: 'or' })}
          >
            满足任一 (OR)
          </button>
        </div>

        <div className="ws-filter-actions">
          <button
            type="button"
            className="ws-block-chip-btn"
            onClick={handleAddCondition}
          >
            <Plus size={13} strokeWidth={1.9} />
            <span>添加条件</span>
          </button>
          {group.conditions.length > 0 ? (
            <button
              type="button"
              className="ws-block-chip-btn"
              onClick={() => onChange({ op: group.op, conditions: [] })}
            >
              <span>清空</span>
            </button>
          ) : null}
          <button
            type="button"
            className="ws-block-chip-btn"
            aria-label="收起组合筛选栏"
            onClick={onClose}
          >
            <X size={13} strokeWidth={1.8} />
          </button>
        </div>
      </div>

      {group.conditions.length > 0 ? (
        <div className="ws-filter-rows">
          {group.conditions.map((cond) => {
            const hideValue =
              cond.operator === 'is_empty' || cond.operator === 'is_not_empty';
            return (
              <div key={cond.id} className="ws-filter-row">
                <Select
                  className="ws-filter-row-select"
                  ariaLabel="筛选字段"
                  value={cond.fieldKey}
                  onChange={(fieldKey) => handleUpdateCondition(cond.id, { fieldKey })}
                  options={fields.map((f) => ({ value: f.key, label: f.name }))}
                />
                <Select
                  className="ws-filter-row-select"
                  ariaLabel="比较运算"
                  value={cond.operator}
                  onChange={(op) =>
                    handleUpdateCondition(cond.id, {
                      operator: op as WebConditionOperator,
                    })
                  }
                  options={OPERATOR_OPTIONS}
                />
                {!hideValue ? (
                  <input
                    type="text"
                    className="ws-filter-row-input"
                    value={cond.value}
                    placeholder="输入筛选值…"
                    onChange={(e) =>
                      handleUpdateCondition(cond.id, { value: e.target.value })
                    }
                    onCompositionStart={() => {
                      composingRef.current = true;
                    }}
                    onCompositionEnd={() => {
                      composingRef.current = false;
                    }}
                    onKeyDown={(e) => {
                      if (
                        e.nativeEvent.isComposing ||
                        e.keyCode === 229 ||
                        composingRef.current
                      ) {
                        return;
                      }
                      if (e.key === 'Escape') onClose();
                    }}
                  />
                ) : null}
                <button
                  type="button"
                  className="ws-block-chip-btn"
                  aria-label="删除条件"
                  onClick={() => handleRemoveCondition(cond.id)}
                >
                  <Trash2 size={13} strokeWidth={1.75} />
                </button>
              </div>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}
