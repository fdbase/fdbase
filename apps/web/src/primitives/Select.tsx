import { ChevronDown } from 'lucide-react';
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
  const selectClass = className ? `tone-select ${className}` : 'tone-select';

  return (
    <span className="tone-select-wrap">
      <select
        id={id}
        aria-label={ariaLabel}
        className={selectClass}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        disabled={disabled}
        required={required}
      >
        {placeholder ? (
          <option value="" disabled>
            {placeholder}
          </option>
        ) : null}
        {options.map((option) => (
          <option
            key={option.value}
            value={option.value}
            disabled={option.disabled}
          >
            {option.label}
          </option>
        ))}
      </select>
      <span className="tone-select-chevron" aria-hidden="true">
        <ChevronDown size={14} strokeWidth={1.75} />
      </span>
    </span>
  );
}
