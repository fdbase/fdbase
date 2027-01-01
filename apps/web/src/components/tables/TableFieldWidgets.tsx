import type { ReactNode } from 'react';
import { Check } from 'lucide-react';
import type {
  SpaceId,
  SpaceMemberSummary,
  StrongFieldType,
  TableFieldView,
} from '../../api/types';
import {
  extractMemberPills,
  extractRelationPills,
  formatCellDisplay,
  getSelectOptions,
  getStrongFieldLabel,
  isComputedField,
  isImeEvent,
  parseChoicesInput,
  parseDateRangeValue,
  resolveStrongFieldType,
} from '../../hooks/tables/tableContract';
import { Select } from '../../primitives';
import { StrongFieldIcon, type StrongFieldIconProps } from './StrongFieldIcon';
import { TableFieldControlExtra } from './TableFieldControlsExtra';

export { StrongFieldIcon, type StrongFieldIconProps };

export interface TableFieldControlProps {
  field: TableFieldView;
  value: unknown;
  onChange: (nextVal: unknown) => void;
  composingRef: { current: boolean };
  disabled: boolean;
  variant?: 'dialog' | 'drawer';
  spaceId?: SpaceId;
  spaceMembers?: readonly SpaceMemberSummary[];
  memberNameMap?: ReadonlyMap<string, string>;
  onTriggerButton?: () => Promise<void>;
  onAiFill?: () => Promise<void>;
  onSubmitShortcut?: () => void;
}

const EXTRA_CONTROL_TYPES = new Set<StrongFieldType>([
  'currency',
  'progress',
  'rating',
  'stage',
  'location',
  'attachment',
  'button',
  'ai_field',
]);

export function TableFieldControl({
  field,
  value,
  onChange,
  composingRef,
  disabled,
  variant = 'dialog',
  spaceId,
  spaceMembers = [],
  memberNameMap,
  onTriggerButton,
  onAiFill,
  onSubmitShortcut,
}: TableFieldControlProps): ReactNode {
  const strong = resolveStrongFieldType(field);
  const inputClass = variant === 'drawer' ? 'rpd-input' : 'roster-dialog-input';

  if (EXTRA_CONTROL_TYPES.has(strong)) {
    return (
      <TableFieldControlExtra
        field={field}
        value={value}
        onChange={onChange}
        composingRef={composingRef}
        disabled={disabled}
        inputClass={inputClass}
        spaceId={spaceId}
        memberNameMap={memberNameMap}
        onTriggerButton={onTriggerButton}
        onAiFill={onAiFill}
        onSubmitShortcut={onSubmitShortcut}
      />
    );
  }

  if (isComputedField(field)) {
    const formatted = formatCellDisplay(field, value, memberNameMap);
    return (
      <div className="tables-computed-readonly">
        <span className="tables-computed-badge">{getStrongFieldLabel(strong)}</span>
        <span className="tables-computed-value tabular-nums">
          {formatted || '（系统自动生成）'}
        </span>
      </div>
    );
  }

  if (strong === 'boolean') {
    const checked = Boolean(value);
    return (
      <label className={variant === 'drawer' ? 'rpd-checkbox-row' : 'tables-dialog-checkbox-row'}>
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
          onCompositionStart={() => { composingRef.current = true; }}
          onCompositionEnd={() => { composingRef.current = false; }}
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
            if (!nextStart && !end) onChange(null);
            else {
              onChange({
                start: nextStart,
                ...(end ? { end } : {}),
                ...(parsed?.reminder_at ? { reminder_at: parsed.reminder_at } : {}),
              });
            }
          }}
        />
        <span className="tables-daterange-sep" aria-hidden="true">~</span>
        <input
          type="date"
          className={inputClass}
          aria-label={`${field.name} 结束日期`}
          value={end}
          disabled={disabled}
          onChange={(e) => {
            const nextEnd = e.target.value;
            if (!start && !nextEnd) onChange(null);
            else {
              onChange({
                start: start || nextEnd,
                ...(nextEnd ? { end: nextEnd } : {}),
                ...(parsed?.reminder_at ? { reminder_at: parsed.reminder_at } : {}),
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
      return (
        <Select
          ariaLabel={field.name}
          value={pills[0]?.id ?? ''}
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
        onCompositionStart={() => { composingRef.current = true; }}
        onCompositionEnd={() => { composingRef.current = false; }}
      />
    );
  }

  if (strong === 'relation' || strong === 'bi_relation') {
    const pills = extractRelationPills(value);
    return (
      <div className="tables-relation-control">
        {pills.length > 0 ? (
          <div className="tables-pill-list">
            {pills.map((pill) => (
              <span key={pill.id} className="tables-pill is-relation" title={pill.id}>
                {pill.label}
              </span>
            ))}
          </div>
        ) : null}
        <input
          type="text"
          className={inputClass}
          value={pills.map((p) => p.id).join(', ')}
          disabled={disabled}
          placeholder="输入关联记录 ID（多个以逗号分隔）"
          onChange={(e) => onChange(e.target.value)}
          onCompositionStart={() => { composingRef.current = true; }}
          onCompositionEnd={() => { composingRef.current = false; }}
        />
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
            : strong === 'phone'
              ? 'tel'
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
      className={`${inputClass}${strong === 'barcode' ? ' tfc-mono-input' : ''}`}
      value={safeStringValue}
      disabled={disabled}
      placeholder={
        strong === 'url'
          ? 'https://example.com'
          : strong === 'email'
            ? 'name@example.com'
            : strong === 'phone'
              ? '+86 138 0000 0000'
              : strong === 'barcode'
                ? '输入条码或二维码内容'
                : strong === 'group'
                  ? '输入群组名称或 ID'
                  : `输入${field.name}`
      }
      onChange={(e) => onChange(e.target.value)}
      onCompositionStart={() => { composingRef.current = true; }}
      onCompositionEnd={() => { composingRef.current = false; }}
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
