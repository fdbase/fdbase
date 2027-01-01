import type { ReactNode } from 'react';
import {
  Calculator,
  Calendar,
  CalendarRange,
  Check,
  CheckSquare,
  CircleDot,
  GitBranch,
  Hash,
  Link2,
  Mail,
  Sigma,
  Tags,
  Type,
  User,
} from 'lucide-react';
import type {
  SpaceMemberSummary,
  StrongFieldType,
  TableFieldView,
} from '../../api/types';
import {
  extractMemberPills,
  extractRelationPills,
  formatCellDisplay,
  getSelectOptions,
  isImeEvent,
  parseChoicesInput,
  parseDateRangeValue,
  resolveStrongFieldType,
} from '../../hooks/tables/tableContract';
import { Select } from '../../primitives';

export interface StrongFieldIconProps {
  field: Pick<TableFieldView, 'field_type' | 'options_json'>;
  size?: number;
}

export function StrongFieldIcon({ field, size = 13 }: StrongFieldIconProps) {
  const strong: StrongFieldType = resolveStrongFieldType(field);
  switch (strong) {
    case 'text':
      return <Type size={size} strokeWidth={1.75} />;
    case 'number':
      return <Hash size={size} strokeWidth={1.75} />;
    case 'boolean':
      return <CheckSquare size={size} strokeWidth={1.75} />;
    case 'date':
      return <Calendar size={size} strokeWidth={1.75} />;
    case 'date_range':
      return <CalendarRange size={size} strokeWidth={1.75} />;
    case 'select':
      return <CircleDot size={size} strokeWidth={1.75} />;
    case 'multi_select':
      return <Tags size={size} strokeWidth={1.75} />;
    case 'url':
      return <Link2 size={size} strokeWidth={1.75} />;
    case 'email':
      return <Mail size={size} strokeWidth={1.75} />;
    case 'member':
      return <User size={size} strokeWidth={1.75} />;
    case 'relation':
      return <GitBranch size={size} strokeWidth={1.75} />;
    case 'rollup':
      return <Sigma size={size} strokeWidth={1.75} />;
    case 'formula':
      return <Calculator size={size} strokeWidth={1.75} />;
  }
}

export interface TableFieldControlProps {
  field: TableFieldView;
  value: unknown;
  onChange: (nextVal: unknown) => void;
  composingRef: { current: boolean };
  disabled: boolean;
  variant?: 'dialog' | 'drawer';
  spaceMembers?: readonly SpaceMemberSummary[];
  memberNameMap?: ReadonlyMap<string, string>;
  onSubmitShortcut?: () => void;
}

export function TableFieldControl({
  field,
  value,
  onChange,
  composingRef,
  disabled,
  variant = 'dialog',
  spaceMembers = [],
  memberNameMap,
  onSubmitShortcut,
}: TableFieldControlProps): ReactNode {
  const strong = resolveStrongFieldType(field);
  const inputClass = variant === 'drawer' ? 'rpd-input' : 'roster-dialog-input';

  // Read-only computed fields (formula / rollup) — NEVER editable or overwritten
  if (strong === 'formula' || strong === 'rollup') {
    const formatted = formatCellDisplay(field, value, memberNameMap);
    return (
      <div className="tables-computed-readonly">
        <span className="tables-computed-badge">
          {strong === 'formula' ? '公式' : '汇总'}
        </span>
        <span className="tables-computed-value tabular-nums">
          {formatted || '（自动计算）'}
        </span>
      </div>
    );
  }

  if (strong === 'boolean') {
    const checked = Boolean(value);
    return (
      <label
        className={
          variant === 'drawer' ? 'rpd-checkbox-row' : 'tables-dialog-checkbox-row'
        }
      >
        <input
          type="checkbox"
          checked={checked}
          disabled={disabled}
          onChange={(e) => onChange(e.target.checked)}
        />
        <span>{checked ? '是' : '否'}</span>
      </label>
    );
  }

  if (strong === 'select') {
    const options = getSelectOptions(field);
    const current = typeof value === 'string' ? value : '';
    const extraMissing =
      current && !options.some((opt) => opt.label === current)
        ? [{ value: current, label: current }]
        : [];
    return (
      <Select
        ariaLabel={field.name}
        value={current}
        disabled={disabled}
        onChange={onChange}
        options={[
          { value: '', label: '（未选择）' },
          ...options.map((opt) => ({ value: opt.label, label: opt.label })),
          ...extraMissing,
        ]}
      />
    );
  }

  if (strong === 'multi_select') {
    const options = getSelectOptions(field);
    const selected = Array.isArray(value)
      ? value.filter((v): v is string => typeof v === 'string')
      : [];
    if (options.length === 0) {
      return (
        <input
          type="text"
          className={inputClass}
          value={selected.join(', ')}
          disabled={disabled}
          placeholder="以逗号分隔多个标签"
          onChange={(e) => onChange(parseChoicesInput(e.target.value))}
          onCompositionStart={() => {
            composingRef.current = true;
          }}
          onCompositionEnd={() => {
            composingRef.current = false;
          }}
        />
      );
    }
    return (
      <div className="rpd-multiselect-grid">
        {options.map((opt) => {
          const isSelected = selected.includes(opt.label);
          return (
            <button
              key={opt.label}
              type="button"
              disabled={disabled}
              className={`rpd-choice-chip${isSelected ? ' is-selected' : ''}`}
              onClick={() => {
                const next = isSelected
                  ? selected.filter((item) => item !== opt.label)
                  : [...selected, opt.label];
                onChange(next);
              }}
            >
              {isSelected ? <Check size={12} strokeWidth={2.2} /> : null}
              <span>{opt.label}</span>
            </button>
          );
        })}
      </div>
    );
  }

  if (strong === 'date_range') {
    const parsed = parseDateRangeValue(value);
    const start = parsed?.start ?? '';
    const end = parsed?.end ?? '';
    return (
      <div className="tables-daterange-control">
        <input
          type="date"
          className={inputClass}
          aria-label={`${field.name} 开始日期`}
          value={start}
          disabled={disabled}
          onChange={(e) => {
            const nextStart = e.target.value;
            if (!nextStart && !end) {
              onChange(null);
            } else {
              onChange({
                start: nextStart,
                ...(end ? { end } : {}),
                ...(parsed?.reminder_at
                  ? { reminder_at: parsed.reminder_at }
                  : {}),
              });
            }
          }}
        />
        <span className="tables-daterange-sep" aria-hidden="true">
          ~
        </span>
        <input
          type="date"
          className={inputClass}
          aria-label={`${field.name} 结束日期`}
          value={end}
          disabled={disabled}
          onChange={(e) => {
            const nextEnd = e.target.value;
            if (!start && !nextEnd) {
              onChange(null);
            } else {
              onChange({
                start: start || nextEnd,
                ...(nextEnd ? { end: nextEnd } : {}),
                ...(parsed?.reminder_at
                  ? { reminder_at: parsed.reminder_at }
                  : {}),
              });
            }
          }}
        />
      </div>
    );
  }

  if (strong === 'member') {
    const multiple = Boolean(field.options_json?.multiple);
    const pills = extractMemberPills(value, memberNameMap);
    if (!multiple && spaceMembers.length > 0) {
      const currentId = pills[0]?.id ?? '';
      return (
        <Select
          ariaLabel={field.name}
          value={currentId}
          disabled={disabled}
          onChange={(nextId) => onChange(nextId || null)}
          options={[
            { value: '', label: '（未指定成员）' },
            ...spaceMembers.map((m) => ({
              value: m.user_id,
              label: m.display_name || m.email || m.user_id,
            })),
          ]}
        />
      );
    }
    if (multiple && spaceMembers.length > 0) {
      const selectedIds = pills.map((p) => p.id);
      return (
        <div className="rpd-multiselect-grid">
          {spaceMembers.map((m) => {
            const active = selectedIds.includes(m.user_id);
            return (
              <button
                key={m.user_id}
                type="button"
                disabled={disabled}
                className={`rpd-choice-chip${active ? ' is-selected' : ''}`}
                onClick={() => {
                  const next = active
                    ? selectedIds.filter((id) => id !== m.user_id)
                    : [...selectedIds, m.user_id];
                  onChange(next);
                }}
              >
                {active ? <Check size={12} strokeWidth={2.2} /> : null}
                <span>{m.display_name || m.email}</span>
              </button>
            );
          })}
        </div>
      );
    }
    return (
      <input
        type="text"
        className={inputClass}
        value={pills.map((p) => p.id).join(', ')}
        disabled={disabled}
        placeholder="输入成员 ID"
        onChange={(e) => onChange(e.target.value)}
        onCompositionStart={() => {
          composingRef.current = true;
        }}
        onCompositionEnd={() => {
          composingRef.current = false;
        }}
      />
    );
  }

  if (strong === 'relation') {
    const pills = extractRelationPills(value);
    return (
      <div className="tables-relation-control">
        {pills.length > 0 ? (
          <div className="tables-pill-list">
            {pills.map((pill) => (
              <span
                key={pill.id}
                className="tables-pill is-relation"
                title={pill.id}
              >
                {pill.label}
              </span>
            ))}
          </div>
        ) : (
          <span className="tables-dialog-hint">暂未关联记录</span>
        )}
      </div>
    );
  }

  const inputType =
    strong === 'number'
      ? 'number'
      : strong === 'date'
        ? 'date'
        : strong === 'email'
          ? 'email'
          : strong === 'url'
            ? 'url'
            : 'text';

  const safeStringValue =
    value === undefined || value === null
      ? ''
      : typeof value === 'object'
        ? formatCellDisplay(field, value, memberNameMap)
        : String(value);

  return (
    <input
      type={inputType}
      step={strong === 'number' ? 'any' : undefined}
      className={inputClass}
      value={safeStringValue}
      disabled={disabled}
      placeholder={
        strong === 'url'
          ? 'https://example.com'
          : strong === 'email'
            ? 'name@example.com'
            : `输入${field.name}`
      }
      onChange={(e) => onChange(e.target.value)}
      onCompositionStart={() => {
        composingRef.current = true;
      }}
      onCompositionEnd={() => {
        composingRef.current = false;
      }}
      onKeyDown={(e) => {
        if (isImeEvent(e, composingRef)) return;
        if (onSubmitShortcut && e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
          e.preventDefault();
          onSubmitShortcut();
        }
      }}
    />
  );
}
