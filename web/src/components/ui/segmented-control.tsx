"use client";
/* @tone-ui-primitive */

import * as React from "react";
import { toneCn } from "@/lib/tone-cn";
import { type ToneLocale, triggerToneSound } from "@/lib/tone-format";
import {
  mergeRefs,
  triggerToneHaptic,
  useToneLiquidPill,
  useToneLocale,
  useToneMotionMode,
} from "@/lib/tone-runtime";

export interface ToneSegmentedOption<T extends string> {
  value: T;
  label: React.ReactNode;
  icon?: React.ReactNode;
  disabled?: boolean;
}

export function ToneSegmentedControl<T extends string>({
  ref,
  options,
  value: controlledValue,
  defaultValue,
  onChange,
  size = "sm",
  fullWidth = false,
  haptic = true,
  sound = true,
  ariaLabel,
  "aria-label": ariaLabelAttr,
  locale: localeProp,
  className = "",
}: {
  ref?: React.Ref<HTMLDivElement>;
  options: ReadonlyArray<ToneSegmentedOption<T>>;
  value?: T;
  defaultValue?: T;
  onChange?: (value: T) => void;
  size?: "sm" | "md";
  fullWidth?: boolean;
  haptic?: boolean;
  sound?: boolean;
  ariaLabel?: string;
  "aria-label"?: string;
  locale?: ToneLocale;
  className?: string;
}) {
  const locale = useToneLocale(localeProp);
  const isZh = locale === "zh";
  const resolvedAriaLabel = ariaLabelAttr ?? ariaLabel ?? (isZh ? "分段控制" : "Segmented control");
  const motionMode = useToneMotionMode();
  const reduced = motionMode !== "normal";
  const pillRadiusClass = "rounded-[var(--tone-radius-pill)]";

  const isControlled = controlledValue !== undefined;
  const [uncontrolledValue, setUncontrolledValue] = React.useState<T | undefined>(
    () => defaultValue ?? options[0]?.value,
  );
  const value = isControlled ? controlledValue : (uncontrolledValue ?? options[0]?.value);

  const hostRef = React.useRef<HTMLDivElement | null>(null);
  const tabRefs = React.useRef<Array<HTMLButtonElement | null>>([]);

  const selectValue = React.useCallback(
    (nextVal: T) => {
      if (nextVal === value) return;
      if (haptic) triggerToneHaptic("selection");
      if (sound) triggerToneSound("tick");
      if (!isControlled) setUncontrolledValue(nextVal);
      onChange?.(nextVal);
    },
    [haptic, isControlled, onChange, sound, value],
  );

  const liquidPill = useToneLiquidPill<T>({
    items: options,
    activeValue: value,
    enabled: !reduced,
    hostRef,
    itemRefs: tabRefs,
    onSelect: selectValue,
    thresholdPx: 6,
  });

  const padClass =
    size === "sm"
      ? "h-[var(--tone-control-h-sm)] px-3.5 text-[length:var(--tone-text-sm)]"
      : "h-[var(--tone-control-h-md)] px-4 text-[length:var(--tone-text-caption)]";

  const enabledIndices = options.map((o, i) => (o.disabled ? -1 : i)).filter((i) => i >= 0);

  const handleKeyDown = (e: React.KeyboardEvent<HTMLButtonElement>, idx: number) => {
    if (enabledIndices.length === 0) return;
    let nextIdx: number | null = null;
    if (e.key === "ArrowRight" || e.key === "ArrowDown") {
      const pos = enabledIndices.indexOf(idx);
      nextIdx = enabledIndices[(pos + 1) % enabledIndices.length] ?? null;
    } else if (e.key === "ArrowLeft" || e.key === "ArrowUp") {
      const pos = enabledIndices.indexOf(idx);
      nextIdx = enabledIndices[(pos - 1 + enabledIndices.length) % enabledIndices.length] ?? null;
    } else if (e.key === "Home") {
      nextIdx = enabledIndices[0] ?? null;
    } else if (e.key === "End") {
      nextIdx = enabledIndices[enabledIndices.length - 1] ?? null;
    }
    if (nextIdx !== null) {
      e.preventDefault();
      const target = options[nextIdx];
      if (target && !target.disabled) {
        selectValue(target.value);
        tabRefs.current[nextIdx]?.focus();
      }
    }
  };

  const hasActive = options.some((o) => o.value === value && !o.disabled);
  const firstEnabledIdx = enabledIndices[0] ?? 0;

  const radioButtons = options.map((opt, idx) => {
    const active = opt.value === value;
    const isFocusable = active || (!hasActive && idx === firstEnabledIdx);
    return (
      <button
        key={opt.value}
        ref={(el) => {
          tabRefs.current[idx] = el;
        }}
        type="button"
        role="radio"
        tabIndex={opt.disabled ? -1 : isFocusable ? 0 : -1}
        disabled={opt.disabled}
        aria-checked={active}
        onPointerDown={(e) => {
          if (opt.disabled || e.button !== 0) return;
          if (!reduced) {
            liquidPill.onPointerDownItem(e, opt.value);
          }
        }}
        onKeyDown={(e) => handleKeyDown(e, idx)}
        onClick={() => {
          if (liquidPill.shouldSuppressClick()) return;
          if (!opt.disabled) selectValue(opt.value);
        }}
        className={toneCn(
          "tone-focus relative inline-flex items-center justify-center gap-1.5 whitespace-nowrap transition-colors duration-[var(--tone-dur-micro)] ease-[var(--tone-ease-out)]",
          pillRadiusClass,
          fullWidth && "min-w-0 flex-1",
          active
            ? "text-[var(--tone-ink)]"
            : opt.disabled
              ? "text-[var(--tone-ink-secondary)]"
              : "text-[var(--tone-ink-secondary)] hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-ink)]",
          opt.disabled ? "cursor-not-allowed opacity-45" : "cursor-pointer",
          padClass,
        )}
      >
        {active && !liquidPill.ready && (
          <span
            aria-hidden="true"
            className={toneCn(
              "tone-glass-pill-active pointer-events-none absolute inset-0",
              pillRadiusClass,
            )}
          />
        )}
        <span data-tone-pill-label="" className="relative z-10 inline-flex items-center gap-1.5">
          {opt.icon}
          <span className="inline-grid">
            <span
              aria-hidden="true"
              className="invisible col-start-1 row-start-1 font-semibold select-none"
            >
              {opt.label}
            </span>
            <span
              className={toneCn(
                "col-start-1 row-start-1",
                active ? "font-semibold" : "font-medium",
              )}
            >
              {opt.label}
            </span>
          </span>
        </span>
      </button>
    );
  });

  return (
    <div
      ref={mergeRefs(hostRef, ref)}
      role="radiogroup"
      aria-label={resolvedAriaLabel}
      data-tone-glass-host=""
      style={{ fontFamily: "var(--tone-font-sans)" }}
      className={toneCn(
        "relative isolate max-w-full touch-pan-y items-center gap-1 overflow-visible bg-transparent py-0.5 select-none",
        pillRadiusClass,
        fullWidth ? "flex w-full" : "inline-flex",
        className,
      )}
    >
      <span
        ref={liquidPill.pillRef}
        data-tone-glass-highlight=""
        aria-hidden="true"
        style={{ opacity: 0 }}
        className={toneCn(
          "tone-glass-pill-active pointer-events-none absolute top-0 left-0",
          pillRadiusClass,
        )}
      />
      {radioButtons}
    </div>
  );
}

export const SegmentedControl = ToneSegmentedControl;
export type SegmentedOption<T extends string> = ToneSegmentedOption<T>;
