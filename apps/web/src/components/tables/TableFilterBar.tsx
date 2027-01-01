import { useRef } from 'react';
import { Plus, Trash2, X } from 'lucide-react';
import type { TableFieldView, TableFilterOperator } from '../../api/types';
import {
  isImeEvent,
  type UiFilterCondition,
  type UiFilterGroup,
} from '../../hooks/tables/tableContract';
import { Select } from '../../primitives';

const OPERATOR_OPTIONS: Array<{ value: TableFilterOperator; label: string }> = [
  { value: 'contains', label: '包含' },
  { value: 'not_contains', label: '不包含' },
  { value: 'eq', label: '等于' },
  { value: 'neq', label: '不等于' },
  { value: 'gt', label: '大于' },
  { value: 'gte', label: '大于等于' },
  { value: 'lt', label: '小于' },
  { value: 'lte', label: '小于等于' },
  { value: 'is_empty', label: '为空' },
  { value: 'is_not_empty', label: '非空' },
];

export interface TableFilterBarProps {
  fields: readonly TableFieldView[];
  group: UiFilterGroup;
  onChange: (next: UiFilterGroup) => void;
  onReset: () => void;
  onClose: () => void;
}

export function TableFilterBar({
  fields,
  group,
  onChange,
  onReset,
  onClose,
}: TableFilterBarProps) {
  const composingRef = useRef(false);

  const handleAddCondition = () => {
    const defaultField = fields[0]?.key ?? '';
    const nextCond: UiFilterCondition = {
      id: `flt-${Date.now()}-${group.conditions.length}`,
      fieldKey: defaultField,
      operator: 'contains',
      value: '',
    };
    onChange({ ...group, conditions: [...group.conditions, nextCond] });
  };

  const handleUpdateCondition = (
    id: string,
    patch: Partial<UiFilterCondition>,
  ) => {
    onChange({
      ...group,
      conditions: group.conditions.map((c) =>
        c.id === id ? { ...c, ...patch } : c,
      ),
    });
  };

  const handleRemoveCondition = (id: string) => {
    onChange({
      ...group,
      conditions: group.conditions.filter((c) => c.id !== id),
    });
  };

  return (
    <div className="tables-filter-bar" data-testid="tables-filter-bar">
      <div className="tables-filter-bar-top">
        <div
          className="tables-filter-logic"
          role="radiogroup"
          aria-label="筛选组合逻辑"
        >
          <button
            type="button"
            role="radio"
            aria-checked={group.op === 'and'}
            className={`tables-filter-logic-btn${group.op === 'and' ? ' is-active' : ''}`}
            onClick={() => onChange({ ...group, op: 'and' })}
          >
            满足全部 (AND)
          </button>
          <button
            type="button"
            role="radio"
            aria-checked={group.op === 'or'}
            className={`tables-filter-logic-btn${group.op === 'or' ? ' is-active' : ''}`}
            onClick={() => onChange({ ...group, op: 'or' })}
          >
            满足任一 (OR)
          </button>
        </div>

        <div className="tables-filter-bar-actions">
          <button
            type="button"
            className="tables-btn-secondary"
            onClick={handleAddCondition}
            disabled={fields.length === 0}
          >
            <Plus size={12} strokeWidth={1.9} />
            <span>添加条件</span>
          </button>
          {group.conditions.length > 0 ? (
            <button
              type="button"
              className="tables-btn-secondary"
              onClick={onReset}
            >
              <span>清空</span>
            </button>
          ) : null}
          <button
            type="button"
            className="tables-btn-secondary"
            aria-label="收起筛选栏"
            onClick={onClose}
          >
            <X size={12} strokeWidth={1.8} />
          </button>
        </div>
      </div>

      {group.conditions.length > 0 ? (
        <div className="tables-filter-rows">
          {group.conditions.map((cond) => {
            const hideValue =
              cond.operator === 'is_empty' || cond.operator === 'is_not_empty';
            return (
              <div key={cond.id} className="tables-filter-row">
                <Select
                  className="tables-filter-select"
                  ariaLabel="筛选字段"
                  value={cond.fieldKey}
                  onChange={(fieldKey) =>
                    handleUpdateCondition(cond.id, { fieldKey })
                  }
                  options={fields.map((f) => ({ value: f.key, label: f.name }))}
                />
                <Select
                  className="tables-filter-select"
                  ariaLabel="比较运算"
                  value={cond.operator}
                  onChange={(op) =>
                    handleUpdateCondition(cond.id, {
                      operator: op as TableFilterOperator,
                    })
                  }
                  options={OPERATOR_OPTIONS}
                />
                {!hideValue ? (
                  <input
                    type="text"
                    className="tables-filter-input"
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
                      if (isImeEvent(e, composingRef)) return;
                      if (e.key === 'Escape') onClose();
                    }}
                  />
                ) : null}
                <button
                  type="button"
                  className="tables-filter-remove-btn"
                  aria-label="删除筛选条件"
                  onClick={() => handleRemoveCondition(cond.id)}
                >
                  <Trash2 size={13} strokeWidth={1.75} />
                </button>
              </div>
            );
          })}
        </div>
      ) : (
        <p className="tables-dialog-hint">
          点击「添加条件」使用服务端 AND / OR 多条件组合筛选。
        </p>
      )}
    </div>
  );
}
