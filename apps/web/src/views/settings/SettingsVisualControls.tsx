import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from 'react';
import { Check, ChevronRight, Copy, Eye, EyeOff } from 'lucide-react';

export interface SettingsOptionCardItem<T extends string = string> {
  readonly value: T;
  readonly title: string;
  readonly icon?: ReactNode;
  readonly thumbnailSrc?: string;
  readonly thumbnailAlt?: string;
}

export interface SettingsOptionCardsProps<T extends string = string> {
  id?: string;
  ariaLabel: string;
  value: T;
  options: ReadonlyArray<SettingsOptionCardItem<T>>;
  onChange: (value: T) => void;
  disabled?: boolean;
  columns?: 2 | 3;
}

export function SettingsOptionCards<T extends string = string>({
  id,
  ariaLabel,
  value,
  options,
  onChange,
  disabled = false,
  columns,
}: SettingsOptionCardsProps<T>) {
  const cols = columns ?? (options.length <= 2 ? 2 : 3);
  const buttonRefs = useRef<Array<HTMLButtonElement | null>>([]);

  const handleKeyDown = useCallback(
    (index: number, event: KeyboardEvent<HTMLButtonElement>) => {
      if (disabled || options.length === 0) return;
      let nextIndex = -1;
      if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
        nextIndex = (index + 1) % options.length;
      } else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
        nextIndex = (index - 1 + options.length) % options.length;
      } else if (event.key === 'Home') {
        nextIndex = 0;
      } else if (event.key === 'End') {
        nextIndex = options.length - 1;
      }
      if (nextIndex < 0) return;
      event.preventDefault();
      onChange(options[nextIndex].value);
      buttonRefs.current[nextIndex]?.focus?.();
    },
    [disabled, onChange, options],
  );

  return (
    <div
      id={id}
      className={`settings-option-cards is-cols-${cols}`}
      role="radiogroup"
      aria-label={ariaLabel}
    >
      {options.map((option, index) => {
        const selected = option.value === value;
        const hasThumb = Boolean(option.thumbnailSrc);
        return (
          <button
            key={option.value}
            ref={(el) => {
              buttonRefs.current[index] = el;
            }}
            type="button"
            role="radio"
            aria-checked={selected}
            disabled={disabled}
            className={`settings-option-card${hasThumb ? ' has-thumb' : ''}${
              selected ? ' is-active' : ''
            }`}
            onClick={() => {
              if (!disabled) onChange(option.value);
            }}
            onKeyDown={(e) => handleKeyDown(index, e)}
          >
            {option.thumbnailSrc ? (
              <>
                <span className="settings-option-card-thumb">
                  <img
                    src={option.thumbnailSrc}
                    alt={option.thumbnailAlt ?? option.title}
                    className="settings-option-card-img"
                  />
                  {selected ? (
                    <span
                      className="settings-option-card-badge"
                      aria-hidden="true"
                    >
                      <Check size={12} strokeWidth={2.5} />
                    </span>
                  ) : null}
                </span>
                <span className="settings-option-card-footer">
                  {option.icon ? (
                    <span
                      className="settings-option-card-icon"
                      aria-hidden="true"
                    >
                      {option.icon}
                    </span>
                  ) : null}
                  <span className="settings-option-card-title">
                    {option.title}
                  </span>
                </span>
              </>
            ) : (
              <>
                <span className="settings-option-card-main">
                  {option.icon ? (
                    <span
                      className="settings-option-card-icon-badge"
                      aria-hidden="true"
                    >
                      {option.icon}
                    </span>
                  ) : null}
                  <span className="settings-option-card-title">
                    {option.title}
                  </span>
                </span>
                <span
                  className={`settings-option-card-check${
                    selected ? ' is-active' : ''
                  }`}
                  aria-hidden="true"
                >
                  {selected ? <Check size={12} strokeWidth={2.5} /> : null}
                </span>
              </>
            )}
          </button>
        );
      })}
    </div>
  );
}

export interface HiddenTechDetailProps {
  label: string;
  value: string | null | undefined;
  emptyLabel?: string;
  allowReveal?: boolean;
}

export function HiddenTechDetail({
  label,
  value,
  emptyLabel = '未记录',
  allowReveal = true,
}: HiddenTechDetailProps) {
  const [revealed, setRevealed] = useState(false);
  const [copyStatus, setCopyStatus] = useState<'idle' | 'copied'>('idle');
  const resetTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (resetTimerRef.current !== null) {
        window.clearTimeout(resetTimerRef.current);
      }
    };
  }, []);

  const trimmed = value?.trim() ?? '';

  const handleCopy = useCallback(async () => {
    if (!trimmed) return;
    try {
      if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(trimmed);
      }
      setCopyStatus('copied');
      if (resetTimerRef.current !== null) {
        window.clearTimeout(resetTimerRef.current);
      }
      resetTimerRef.current = window.setTimeout(() => {
        setCopyStatus('idle');
        resetTimerRef.current = null;
      }, 1800);
    } catch {
      setCopyStatus('idle');
    }
  }, [trimmed]);

  if (!trimmed) {
    return (
      <span className="settings-tech-detail is-empty" data-tech-label={label}>
        <span className="settings-tech-detail-label">{label}</span>
        <span className="settings-tech-detail-empty">{emptyLabel}</span>
      </span>
    );
  }

  return (
    <span className="settings-tech-detail" data-tech-label={label}>
      <span className="settings-tech-detail-label">{label}</span>
      {revealed ? (
        <code className="settings-tech-detail-value selectable">{trimmed}</code>
      ) : null}
      <button
        type="button"
        className={`settings-tech-detail-btn${
          copyStatus === 'copied' ? ' is-copied' : ''
        }`}
        aria-label={copyStatus === 'copied' ? `已复制${label}` : `复制${label}`}
        title={copyStatus === 'copied' ? `已复制${label}` : `复制${label}`}
        onClick={() => void handleCopy()}
      >
        {copyStatus === 'copied' ? (
          <Check size={12} strokeWidth={2.2} />
        ) : (
          <Copy size={12} strokeWidth={1.75} />
        )}
      </button>
      {allowReveal ? (
        <button
          type="button"
          className="settings-tech-detail-btn"
          aria-label={revealed ? `隐藏${label}` : `查看${label}`}
          aria-expanded={revealed}
          title={revealed ? `隐藏${label}` : `查看${label}`}
          onClick={() => setRevealed((prev) => !prev)}
        >
          {revealed ? (
            <EyeOff size={12} strokeWidth={1.75} />
          ) : (
            <Eye size={12} strokeWidth={1.75} />
          )}
        </button>
      ) : null}
    </span>
  );
}

export function SettingsRowIcon({ children }: { children: ReactNode }) {
  return (
    <span className="settings-row-icon" aria-hidden="true">
      {children}
    </span>
  );
}

export interface SettingsAdvancedDetailsProps {
  summary?: string;
  badge?: ReactNode;
  variant?: 'default' | 'inline';
  children: ReactNode;
}

export function SettingsAdvancedDetails({
  summary = '高级选项',
  badge,
  variant = 'default',
  children,
}: SettingsAdvancedDetailsProps) {
  return (
    <details
      className={`settings-details${variant === 'inline' ? ' is-inline' : ''}`}
    >
      <summary className="settings-details-summary">
        <ChevronRight
          size={14}
          strokeWidth={1.75}
          className="settings-details-chevron"
          aria-hidden="true"
        />
        <span className="settings-details-title">{summary}</span>
        {badge}
      </summary>
      <div className="settings-details-body">{children}</div>
    </details>
  );
}
