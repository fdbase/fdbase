import { useMemo } from 'react';
import { Select as BaseSelect } from '@base-ui/react/select';
import { Check, ChevronDown } from 'lucide-react';
import './primitives.css';

export interface SelectOption {
  value: string;
  label: string;
  disabled?: boolean;
}

export interface SelectProps {
  id?: string;
  ariaLabel: string;
  value: string;
  onChange: (value: string) => void;
  options: Array<SelectOption>;
  placeholder?: string;
  disabled?: boolean;
  required?: boolean;
  className?: string;
}

const EMPTY_VALUE_SENTINEL = '__fdbase_select_empty__';

function encodeOptionValue(raw: string): string {
  return raw === '' ? EMPTY_VALUE_SENTINEL : raw;
}

function decodeOptionValue(encoded: string | null): string {
  if (encoded === null || encoded === EMPTY_VALUE_SENTINEL) {
    return '';
  }
  return encoded;
}

export function Select({
  id,
  ariaLabel,
  value,
  onChange,
  options,
  placeholder,
  disabled = false,
  required = false,
  className,
}: SelectProps) {
  const { encodedItems, labelByEncoded, hasEmptyOption } = useMemo(() => {
    const labelMap = new Map<string, string>();
    let emptyExists = false;
    const mapped = options.map((opt) => {
      if (opt.value === '') {
        emptyExists = true;
      }
      const encoded = encodeOptionValue(opt.value);
      labelMap.set(encoded, opt.label);
      return {
        value: encoded,
        label: opt.label,
        disabled: opt.disabled,
      };
    });
    return {
      encodedItems: mapped,
      labelByEncoded: labelMap,
      hasEmptyOption: emptyExists,
    };
  }, [options]);

  const controlledValue: string | null =
    value === ''
      ? hasEmptyOption
        ? EMPTY_VALUE_SENTINEL
        : null
      : encodeOptionValue(value);

  const selectedLabel =
    controlledValue !== null ? labelByEncoded.get(controlledValue) : undefined;
  const isShowingPlaceholder = selectedLabel === undefined;
  const triggerClass = className ? `tone-select ${className}` : 'tone-select';

  return (
    <BaseSelect.Root<string>
      value={controlledValue}
      onValueChange={(nextValue) => {
        onChange(decodeOptionValue(nextValue));
      }}
      items={encodedItems}
      disabled={disabled}
      required={required}
      modal={false}
    >
      <BaseSelect.Trigger
        id={id}
        aria-label={ariaLabel}
        className={triggerClass}
        disabled={disabled}
      >
        <BaseSelect.Value
          className={`tone-select-value${isShowingPlaceholder ? ' is-placeholder' : ''}`}
        >
          {() => selectedLabel ?? placeholder ?? (value || '请选择')}
        </BaseSelect.Value>
        <BaseSelect.Icon className="tone-select-chevron" aria-hidden="true">
          <ChevronDown size={14} strokeWidth={1.75} />
        </BaseSelect.Icon>
      </BaseSelect.Trigger>

      <BaseSelect.Portal>
        <BaseSelect.Positioner
          className="tone-select-positioner"
          side="bottom"
          align="start"
          sideOffset={6}
          alignItemWithTrigger={false}
        >
          <BaseSelect.Popup className="tone-select-popup">
            <BaseSelect.List className="tone-select-list">
              {encodedItems.map((option) => (
                <BaseSelect.Item
                  key={option.value}
                  value={option.value}
                  disabled={option.disabled}
                  className="tone-select-item"
                >
                  <BaseSelect.ItemText className="tone-select-item-text">
                    {option.label}
                  </BaseSelect.ItemText>
                  <BaseSelect.ItemIndicator
                    className="tone-select-item-indicator"
                    aria-hidden="true"
                  >
                    <Check size={14} strokeWidth={2} />
                  </BaseSelect.ItemIndicator>
                </BaseSelect.Item>
              ))}
            </BaseSelect.List>
          </BaseSelect.Popup>
        </BaseSelect.Positioner>
      </BaseSelect.Portal>
    </BaseSelect.Root>
  );
}
