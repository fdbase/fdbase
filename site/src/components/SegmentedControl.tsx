import type { KeyboardEvent, ReactNode } from "react";

export interface SegmentedOption<T extends string> {
  value: T;
  label: ReactNode;
}

interface SegmentedControlProps<T extends string> {
  idPrefix: string;
  ariaLabel: string;
  options: readonly SegmentedOption<T>[];
  value: T;
  onChange: (value: T) => void;
  panelId?: string;
  size?: "sm" | "md";
}

/**
 * Unified Tone UI segmented control (P0-04 / P1-08):
 * Borderless recessed neutral trough + opaque active paper pill.
 */
export function SegmentedControl<T extends string>({
  idPrefix,
  ariaLabel,
  options,
  value,
  onChange,
  panelId,
  size = "md",
}: SegmentedControlProps<T>) {
  function handleKeyDown(e: KeyboardEvent<HTMLButtonElement>, index: number) {
    let nextIndex = index;
    if (e.key === "ArrowRight") {
      nextIndex = (index + 1) % options.length;
    } else if (e.key === "ArrowLeft") {
      nextIndex = (index - 1 + options.length) % options.length;
    } else if (e.key === "Home") {
      nextIndex = 0;
    } else if (e.key === "End") {
      nextIndex = options.length - 1;
    } else {
      return;
    }
    e.preventDefault();
    const target = options[nextIndex];
    if (target) {
      onChange(target.value);
      document.getElementById(`${idPrefix}-${target.value}`)?.focus();
    }
  }

  const buttonSizeClass =
    size === "sm"
      ? "h-8 px-2.5 text-[12px]"
      : "h-9 px-2.5 text-[12.5px] sm:px-3.5 sm:text-[13px]";

  return (
    <div
      role="tablist"
      aria-label={ariaLabel}
      className="tone-no-scrollbar inline-flex max-w-full items-center gap-0.5 overflow-x-auto rounded-[var(--tone-radius-pill)] bg-[var(--tone-bg-subtle)] p-1"
    >
      {options.map((option, index) => {
        const selected = option.value === value;
        return (
          <button
            key={option.value}
            id={`${idPrefix}-${option.value}`}
            type="button"
            role="tab"
            aria-selected={selected}
            aria-controls={panelId}
            tabIndex={selected ? 0 : -1}
            onClick={() => onChange(option.value)}
            onKeyDown={(e) => handleKeyDown(e, index)}
            className={`tone-btn tone-focus tone-touch-target shrink-0 rounded-[var(--tone-radius-pill)] ${buttonSizeClass} ${
              selected
                ? "bg-[var(--tone-bg-surface)] text-[var(--tone-ink)] shadow-[var(--tone-shadow-xs)]"
                : "text-[var(--tone-ink-secondary)] hover:text-[var(--tone-ink)]"
            }`}
          >
            {option.label}
          </button>
        );
      })}
    </div>
  );
}
