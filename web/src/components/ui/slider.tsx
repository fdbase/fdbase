"use client";
/* @tone-ui-primitive */

import { Slider as BaseSlider } from "@base-ui/react/slider";
import { AnimatePresence, m as motion } from "motion/react";
import * as React from "react";
import { toneCn } from "@/lib/tone-cn";
import { isToneZhLocale, type ToneLocale } from "@/lib/tone-format";
import {
  resolveToneTransition,
  TONE_EXIT_TRANSITION,
  TONE_SPRING_TACTILE,
} from "@/lib/tone-motion";
import { useToneLocale, useToneMotionMode } from "@/lib/tone-runtime";
import { ToneFieldInlineError, useToneFieldContext, useToneFormError } from "@/components/ui/field";

export type ToneSliderValue = number | [number, number];

export interface ToneSliderProps<T extends ToneSliderValue = number> {
  /** Single scalar or `[min, max]` dual-thumb range value. */
  value?: T;
  defaultValue?: T;
  onValueChange?: (val: T) => void;
  onValueCommitted?: (val: T) => void;
  min?: number;
  max?: number;
  step?: number;
  marks?: ReadonlyArray<number | { value: number; label?: string }>;
  /** Slider axis orientation (default `"horizontal"`). */
  orientation?: "horizontal" | "vertical";
  /** Continuous spectrum gradient on track (`"kelvin"`, `"daylight"`, or CSS gradient). */
  trackGradient?: "none" | "kelvin" | "daylight" | (string & {});
  /** Track length in vertical orientation (px or CSS length, default `168`). */
  length?: number | string;
  tone?: "primary" | "accent";
  label?: string;
  formatValue?: (v: number) => string;
  showValue?: boolean;
  /** Show a floating value bubble above the active thumb(s) while dragging (default `true`). */
  showDragTooltip?: boolean;
  disabled?: boolean;
  error?: string | boolean | null;
  id?: string;
  name?: string;
  locale?: ToneLocale;
  "aria-label"?: string;
  "aria-invalid"?: React.AriaAttributes["aria-invalid"];
  "aria-describedby"?: string;
  "aria-labelledby"?: string;
  ref?: React.Ref<HTMLDivElement>;
  className?: string;
}

function resolveSliderGradient(
  trackGradient: ToneSliderProps["trackGradient"],
  isVertical: boolean,
): string | undefined {
  if (!trackGradient || trackGradient === "none") return undefined;
  const dir = isVertical ? "180deg" : "90deg";
  if (trackGradient === "kelvin") {
    return isVertical
      ? `linear-gradient(${dir}, var(--tone-spectrum-cool) 0%, var(--tone-spectrum-mid) 48%, var(--tone-spectrum-warm) 100%)`
      : `linear-gradient(${dir}, var(--tone-spectrum-warm) 0%, var(--tone-spectrum-mid) 50%, var(--tone-spectrum-cool) 100%)`;
  }
  if (trackGradient === "daylight") {
    return isVertical
      ? `linear-gradient(${dir}, var(--tone-spectrum-warm) 0%, var(--tone-spectrum-mid) 100%)`
      : `linear-gradient(${dir}, var(--tone-spectrum-mid) 0%, var(--tone-spectrum-warm) 100%)`;
  }
  return trackGradient;
}

export function ToneSlider<T extends ToneSliderValue = number>({
  value: controlledValue,
  defaultValue,
  onValueChange,
  onValueCommitted,
  min = 0,
  max = 100,
  step = 1,
  marks,
  orientation = "horizontal",
  trackGradient = "none",
  length = 168,
  tone = "accent",
  label,
  formatValue,
  showValue = true,
  showDragTooltip = true,
  disabled: disabledProp,
  error,
  id: idProp,
  name,
  locale: localeProp,
  "aria-label": ariaLabel,
  "aria-invalid": ariaInvalidProp,
  "aria-describedby": ariaDescribedbyProp,
  "aria-labelledby": ariaLabelledbyProp,
  ref,
  className = "",
}: ToneSliderProps<T>) {
  const isZh = isToneZhLocale(useToneLocale(localeProp));
  const fieldCtx = useToneFieldContext();
  const motionMode = useToneMotionMode();
  const reduced = motionMode !== "normal";
  const tooltipEnterTx = resolveToneTransition(TONE_SPRING_TACTILE, motionMode);
  const tooltipExitTx = resolveToneTransition(TONE_EXIT_TRANSITION, motionMode);
  const resolvedLabelledBy =
    ariaLabelledbyProp ?? (!label && !ariaLabel ? fieldCtx?.labelId : undefined);
  const resolvedAriaLabel =
    ariaLabel ??
    label ??
    (resolvedLabelledBy || fieldCtx?.hasLabel ? undefined : isZh ? "滑块" : "Slider");
  const resolvedName = name ?? fieldCtx?.name;
  const formError = useToneFormError(resolvedName);
  const autoId = React.useId();
  const sliderId = idProp ?? fieldCtx?.controlId ?? autoId;
  const effectiveDisabled = Boolean(disabledProp ?? fieldCtx?.disabled);
  const inheritedError = fieldCtx ? null : formError;
  const isAriaInvalid = ariaInvalidProp === true || ariaInvalidProp === "true";
  const hasError =
    Boolean(error) || isAriaInvalid || Boolean(fieldCtx?.invalid) || Boolean(inheritedError);
  const errorMessage =
    typeof error === "string" && error.length > 0 ? error : error === false ? null : inheritedError;
  const showInlineError = Boolean(errorMessage && !fieldCtx?.errorMessage);
  const errorId = `${sliderId}-error`;
  const describedBy =
    [
      ariaDescribedbyProp,
      fieldCtx?.descriptionId,
      fieldCtx?.errorId,
      errorMessage ? errorId : undefined,
    ]
      .filter(Boolean)
      .join(" ") || undefined;
  const thumbRef = React.useRef<HTMLDivElement | null>(null);

  const isRange = Array.isArray(controlledValue) || Array.isArray(defaultValue);
  const fallbackDefault = (
    isRange ? [min, Math.round((min + max) / 2)] : Math.round((min + max) / 2)
  ) as T;
  const [uncontrolledValue, setUncontrolledValue] = React.useState<T>(
    defaultValue !== undefined ? defaultValue : fallbackDefault,
  );
  const [draggingIdx, setDraggingIdx] = React.useState<number | null>(null);

  React.useEffect(() => {
    if (draggingIdx === null) return;
    const stop = () => setDraggingIdx(null);
    window.addEventListener("pointerup", stop, { passive: true });
    window.addEventListener("pointercancel", stop, { passive: true });
    window.addEventListener("blur", stop);
    return () => {
      window.removeEventListener("pointerup", stop);
      window.removeEventListener("pointercancel", stop);
      window.removeEventListener("blur", stop);
    };
  }, [draggingIdx]);

  const isControlled = controlledValue !== undefined;
  const currentValue = (isControlled ? controlledValue : uncontrolledValue) as T;
  const numericValues = Array.isArray(currentValue) ? currentValue : [currentValue as number];
  const isVertical = orientation === "vertical";
  const gradientBg = resolveSliderGradient(trackGradient, isVertical);

  const fmt = (v: number) => (formatValue ? formatValue(v) : String(v));
  const formattedDisplay = Array.isArray(currentValue)
    ? `${fmt(currentValue[0])} – ${fmt(currentValue[1])}`
    : fmt(currentValue as number);

  const handleChange = (nextRaw: number | readonly number[]) => {
    const nextVal = (
      isRange
        ? Array.isArray(nextRaw)
          ? [nextRaw[0] ?? min, nextRaw[1] ?? max]
          : [min, nextRaw]
        : Array.isArray(nextRaw)
          ? (nextRaw[0] ?? min)
          : nextRaw
    ) as T;
    if (!isControlled) setUncontrolledValue(nextVal);
    onValueChange?.(nextVal);
  };

  const fillColor = hasError
    ? "var(--tone-danger-solid)"
    : tone === "primary"
      ? "var(--tone-primary)"
      : "var(--tone-accent)";

  const lengthStyle = isVertical
    ? { height: typeof length === "number" ? `${length}px` : length }
    : undefined;

  const sliderBody = (
    <BaseSlider.Root
      ref={ref}
      id={sliderId}
      name={resolvedName}
      min={min}
      max={max}
      step={step}
      orientation={orientation}
      disabled={effectiveDisabled}
      data-tone={tone}
      value={isRange ? numericValues : numericValues[0]}
      onValueChange={handleChange}
      aria-label={resolvedAriaLabel}
      aria-describedby={describedBy}
      aria-labelledby={resolvedLabelledBy}
      aria-invalid={hasError ? true : ariaInvalidProp}
      data-invalid={hasError ? "true" : undefined}
      onValueCommitted={(nextRaw) => {
        const nextVal = (
          isRange
            ? Array.isArray(nextRaw)
              ? [nextRaw[0] ?? min, nextRaw[1] ?? max]
              : [min, nextRaw]
            : Array.isArray(nextRaw)
              ? (nextRaw[0] ?? min)
              : nextRaw
        ) as T;
        onValueCommitted?.(nextVal);
      }}
      className={toneCn(
        "relative flex touch-none select-none",
        isVertical ? "flex-col items-center justify-center" : "w-full items-center",
        effectiveDisabled && "cursor-not-allowed opacity-[var(--tone-opacity-disabled,0.45)]",
      )}
    >
      <BaseSlider.Control
        style={lengthStyle}
        className={toneCn(
          "relative flex items-center justify-center",
          isVertical
            ? "w-8 flex-col [@media(hover:none),(pointer:coarse)]:w-11"
            : "h-7 w-full [@media(hover:none),(pointer:coarse)]:h-11",
          effectiveDisabled ? "cursor-not-allowed" : "cursor-pointer",
        )}
      >
        <BaseSlider.Track
          style={{
            background: gradientBg ?? "var(--tone-switch-track)",
          }}
          className={toneCn(
            "relative overflow-hidden rounded-[var(--tone-radius-pill)] shadow-[var(--tone-input-trough)]",
            isVertical ? "h-full w-[6px]" : "h-[6px] w-full",
          )}
        >
          {!gradientBg && (
            <BaseSlider.Indicator
              style={{ backgroundColor: fillColor }}
              className="rounded-[var(--tone-radius-pill)] transition-[background-color] duration-[var(--tone-dur-micro)]"
            />
          )}
        </BaseSlider.Track>

        {numericValues.map((val, idx) => {
          const isDragging = draggingIdx === idx;
          const thumbAriaLabel = isRange
            ? `${ariaLabel ?? label ?? (isZh ? "区间" : "Range")} ${
                idx === 0 ? (isZh ? "最小值" : "min") : isZh ? "最大值" : "max"
              }`
            : (ariaLabel ??
              label ??
              (resolvedLabelledBy || fieldCtx?.hasLabel
                ? undefined
                : isZh
                  ? "滑块手柄"
                  : "Slider thumb"));
          return (
            <BaseSlider.Thumb
              key={idx}
              ref={idx === 0 ? thumbRef : undefined}
              index={idx}
              aria-label={thumbAriaLabel}
              aria-labelledby={!isRange ? resolvedLabelledBy : undefined}
              aria-describedby={describedBy}
              onPointerDown={() => setDraggingIdx(idx)}
              onPointerUp={() => setDraggingIdx(null)}
              onPointerCancel={() => setDraggingIdx(null)}
              onBlur={() => setDraggingIdx(null)}
              className={toneCn(
                "tone-slider-thumb tone-focus relative flex items-center justify-center rounded-full",
                "h-[18px] w-[18px]",
                isDragging && "shadow-[var(--tone-shadow-md)]",
              )}
            >
              <AnimatePresence>
                {showDragTooltip && isDragging && (
                  <motion.span
                    key="tone-slider-tooltip"
                    aria-hidden="true"
                    initial={
                      reduced
                        ? { opacity: 0 }
                        : isVertical
                          ? { opacity: 0, scale: 0.84, x: 4 }
                          : { opacity: 0, scale: 0.84, y: 4 }
                    }
                    animate={{ opacity: 1, scale: 1, x: 0, y: 0 }}
                    exit={
                      reduced
                        ? { opacity: 0, transition: tooltipExitTx }
                        : isVertical
                          ? { opacity: 0, scale: 0.88, x: 3, transition: tooltipExitTx }
                          : { opacity: 0, scale: 0.88, y: 3, transition: tooltipExitTx }
                    }
                    transition={tooltipEnterTx}
                    className={toneCn(
                      "tone-tabular tone-glass-floating pointer-events-none absolute z-20 rounded-[var(--tone-radius-sm)] border px-2 py-0.5 text-[length:var(--tone-text-sm)] font-medium whitespace-nowrap text-[var(--tone-ink)]",
                      isVertical ? "end-[calc(100%+8px)]" : "bottom-[calc(100%+8px)]",
                    )}
                  >
                    {fmt(val)}
                  </motion.span>
                )}
              </AnimatePresence>
            </BaseSlider.Thumb>
          );
        })}
      </BaseSlider.Control>
    </BaseSlider.Root>
  );

  const span = max > min ? max - min : 1;
  const renderedMarks =
    marks && marks.length > 0 && !isVertical ? (
      <div className="relative mt-1 h-5 w-full text-[length:var(--tone-text-sm)] text-[var(--tone-ink-muted)]">
        {marks.map((m) => {
          const val = typeof m === "number" ? m : m.value;
          const lbl = typeof m === "number" ? String(m) : (m.label ?? String(m.value));
          const pct = Math.min(100, Math.max(0, ((val - min) / span) * 100));
          const alignClass =
            pct <= 0.5
              ? "translate-x-0"
              : pct >= 99.5
                ? "-translate-x-full rtl:translate-x-full"
                : "-translate-x-1/2 rtl:translate-x-1/2";
          return (
            <span
              key={val}
              style={{ insetInlineStart: `${pct}%` }}
              className={toneCn("tone-tabular absolute top-0 whitespace-nowrap", alignClass)}
            >
              {lbl}
            </span>
          );
        })}
      </div>
    ) : null;

  return (
    <div
      className={toneCn(
        "flex flex-col gap-1.5",
        isVertical ? "inline-flex items-center" : "w-full",
        className,
      )}
    >
      {(label || showValue) && (
        <div
          className={toneCn(
            "flex items-center gap-2 text-[length:var(--tone-text-caption)]",
            isVertical ? "flex-col text-center" : "justify-between",
          )}
        >
          {label ? (
            <label
              htmlFor={sliderId}
              onClick={(e) => {
                e.preventDefault();
                thumbRef.current?.focus();
              }}
              className="font-medium text-[var(--tone-ink-secondary)]"
            >
              {label}
            </label>
          ) : !isVertical ? (
            <span />
          ) : null}
          {showValue && (
            <span className="tone-tabular text-[length:var(--tone-text-sm)] text-[var(--tone-ink-muted)]">
              {formattedDisplay}
            </span>
          )}
        </div>
      )}
      {sliderBody}
      {renderedMarks}
      <ToneFieldInlineError id={errorId} open={showInlineError} message={errorMessage} />
    </div>
  );
}

export const Slider = ToneSlider;
