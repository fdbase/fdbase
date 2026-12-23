"use client";
/* @tone-ui-primitive */
import { NumberField as BaseNumberField } from "@base-ui/react/number-field";
import { AlertCircle, ChevronDown, ChevronUp, Minus, MoveHorizontal, Plus } from "lucide-react";
import * as React from "react";
import { toneCn } from "@/lib/tone-cn";
import { isToneZhLocale, type ToneLocale } from "@/lib/tone-format";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { isImeComposing, triggerToneHaptic, useToneLocale } from "@/lib/tone-runtime";
import { useToneFieldContext, useToneFormError } from "@/components/ui/field";
import { ToneCollapse } from "@/components/ui/presence";

export interface ToneNumberFieldProps {
  value?: number | null;
  defaultValue?: number;
  onValueChange?: (value: number | null) => void;
  min?: number;
  max?: number;
  step?: number;
  smallStep?: number;
  largeStep?: number;
  label?: string;
  placeholder?: string;
  prefix?: React.ReactNode;
  suffix?: React.ReactNode;
  format?: Intl.NumberFormatOptions;
  size?: "sm" | "md" | "lg";
  /** Stepper button layout: `"split"` (− left / + right) or `"stacked"` (right ↑/↓ chevrons). */
  layout?: "split" | "stacked";
  /** Text alignment inside the numeric input (defaults to `"center"` for `split`, `"left"` for `stacked`). */
  align?: "left" | "center" | "right";
  disabled?: boolean;
  readOnly?: boolean;
  required?: boolean;
  allowWheelScrub?: boolean;
  /** Enable horizontal pointer-drag scrubbing on the field label (default `true` when `label` is set). */
  scrub?: boolean;
  error?: string | boolean | null;
  id?: string;
  name?: string;
  locale?: ToneLocale;
  "aria-label"?: string;
  "aria-invalid"?: React.AriaAttributes["aria-invalid"];
  "aria-describedby"?: string;
  "aria-labelledby"?: string;
  className?: string;
}

/**
 * Accessible numeric stepper input backed by `@base-ui/react/number-field` with tabular numerals and tactile step buttons.
 */
export const ToneNumberField = React.forwardRef<HTMLInputElement, ToneNumberFieldProps>(
  function ToneNumberField(
    {
      value,
      defaultValue,
      onValueChange,
      min,
      max,
      step = 1,
      smallStep,
      largeStep,
      label,
      placeholder,
      prefix,
      suffix,
      format,
      size = "md",
      layout = "split",
      align,
      disabled,
      readOnly = false,
      required,
      allowWheelScrub = false,
      scrub = true,
      error,
      id: idProp,
      name,
      locale: localeProp,
      "aria-label": ariaLabelProp,
      "aria-invalid": ariaInvalidProp,
      "aria-describedby": ariaDescribedbyProp,
      "aria-labelledby": ariaLabelledbyProp,
      className = "",
    },
    forwardedRef,
  ) {
    const locale = useToneLocale(localeProp);
    const isZh = isToneZhLocale(locale);
    const fieldCtx = useToneFieldContext();
    const resolvedName = name ?? fieldCtx?.name;
    const formError = useToneFormError(resolvedName);
    const autoId = React.useId();
    const id = idProp ?? fieldCtx?.controlId ?? autoId;
    const errorId = `${id}-error`;

    const effectiveDisabled = Boolean(disabled ?? fieldCtx?.disabled);
    const effectiveRequired = Boolean(required ?? fieldCtx?.required);
    const inheritedError = fieldCtx ? null : formError;
    const isAriaInvalid = ariaInvalidProp === true || ariaInvalidProp === "true";
    const hasError =
      Boolean(error) || isAriaInvalid || Boolean(fieldCtx?.invalid) || Boolean(inheritedError);
    const errorMessage =
      typeof error === "string" && error.length > 0
        ? error
        : error === false
          ? null
          : inheritedError;
    const showInlineError = Boolean(errorMessage && !fieldCtx?.errorMessage);
    const lastErrorRef = React.useRef<string | null>(errorMessage);
    if (errorMessage) lastErrorRef.current = errorMessage;
    const describedBy =
      [
        ariaDescribedbyProp,
        fieldCtx?.descriptionId,
        fieldCtx?.errorId,
        errorMessage ? errorId : undefined,
      ]
        .filter(Boolean)
        .join(" ") || undefined;

    const heightClass =
      size === "sm"
        ? "h-[var(--tone-control-h-sm)]"
        : size === "lg"
          ? "h-[var(--tone-control-h-lg)]"
          : "h-[var(--tone-control-h-md)]";
    const btnWidthClass =
      size === "sm"
        ? "w-8 [@media(hover:none),(pointer:coarse)]:w-11"
        : "w-9 [@media(hover:none),(pointer:coarse)]:w-11";
    const resolvedAlign = align ?? (layout === "split" ? "center" : "left");
    const alignClass =
      resolvedAlign === "right"
        ? "text-end"
        : resolvedAlign === "left"
          ? "text-start"
          : "text-center";

    return (
      <div className={toneCn("min-w-0", className)}>
        <BaseNumberField.Root
          id={id}
          name={resolvedName}
          value={value}
          defaultValue={defaultValue}
          min={min}
          max={max}
          step={step}
          smallStep={smallStep}
          largeStep={largeStep}
          format={format}
          disabled={effectiveDisabled}
          readOnly={readOnly}
          required={effectiveRequired}
          allowWheelScrub={allowWheelScrub}
          onValueChange={(next, details) => {
            if (details.reason === "increment-press" || details.reason === "decrement-press") {
              triggerToneHaptic("selection");
            }
            onValueChange?.(next);
          }}
          className="flex min-w-0 flex-col gap-1.5"
        >
          {label &&
            (scrub && !effectiveDisabled && !readOnly ? (
              <BaseNumberField.ScrubArea className="inline-flex w-fit cursor-ew-resize items-center gap-1.5 select-none">
                <label
                  htmlFor={id}
                  style={{ fontFamily: "var(--tone-font-sans)" }}
                  className="cursor-ew-resize text-[length:var(--tone-text-caption)] font-medium text-[var(--tone-ink-secondary)]"
                >
                  {label}
                  {effectiveRequired && (
                    <span aria-hidden="true" className="ms-0.5 text-[var(--tone-danger-ink)]">
                      *
                    </span>
                  )}
                </label>
                <MoveHorizontal
                  size={12}
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                  aria-hidden="true"
                  className="text-[var(--tone-ink-muted)]"
                />
                <BaseNumberField.ScrubAreaCursor className="tone-glass-floating pointer-events-none flex h-6 w-6 items-center justify-center rounded-full border text-[var(--tone-ink)]">
                  <MoveHorizontal size={13} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                </BaseNumberField.ScrubAreaCursor>
              </BaseNumberField.ScrubArea>
            ) : (
              <label
                htmlFor={id}
                style={{ fontFamily: "var(--tone-font-sans)" }}
                className="text-[length:var(--tone-text-caption)] font-medium text-[var(--tone-ink-secondary)]"
              >
                {label}
                {effectiveRequired && (
                  <span aria-hidden="true" className="ms-0.5 text-[var(--tone-danger-ink)]">
                    *
                  </span>
                )}
              </label>
            ))}
          <BaseNumberField.Group
            data-invalid={hasError ? "true" : undefined}
            data-disabled={effectiveDisabled ? "true" : undefined}
            className={toneCn(
              "tone-field-surface inline-flex w-full min-w-0 items-stretch overflow-hidden rounded-[var(--tone-radius-md)]",
              heightClass,
            )}
          >
            {layout === "split" && (
              <BaseNumberField.Decrement
                aria-label={isZh ? "减少数值" : "Decrease value"}
                className={toneCn(
                  "tone-pressable tone-press-icon tone-focus inline-flex shrink-0 cursor-pointer items-center justify-center border-e border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] text-[var(--tone-ink-secondary)] hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-ink)] active:bg-[var(--tone-bg-active)] disabled:cursor-not-allowed disabled:opacity-[var(--tone-opacity-disabled,0.45)]",
                  btnWidthClass,
                )}
              >
                <Minus size={13} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
              </BaseNumberField.Decrement>
            )}
            <div className="flex min-w-0 flex-1 items-center gap-1 px-2.5">
              {prefix && (
                <span className="shrink-0 text-[length:var(--tone-text-sm)] text-[var(--tone-ink-muted)] select-none">
                  {prefix}
                </span>
              )}
              <BaseNumberField.Input
                ref={forwardedRef}
                placeholder={placeholder}
                aria-label={ariaLabelProp}
                aria-labelledby={ariaLabelledbyProp}
                aria-describedby={describedBy}
                aria-invalid={hasError ? true : ariaInvalidProp}
                onKeyDown={(e) => {
                  if (isImeComposing(e)) {
                    if (e.key === "Enter") e.preventDefault();
                    (
                      e as unknown as { preventBaseUIHandler?: () => void }
                    ).preventBaseUIHandler?.();
                  }
                }}
                style={{ fontFamily: "var(--tone-font-sans)" }}
                className={toneCn(
                  "tone-tabular tone-input-focus w-full min-w-0 bg-transparent text-[16px] font-medium text-[var(--tone-ink)] outline-none placeholder:text-[var(--tone-ink-faint)] sm:text-[length:var(--tone-text-caption)]",
                  size === "sm" && "sm:text-[length:var(--tone-text-sm)]",
                  size === "lg" && "sm:text-[length:var(--tone-text-base)]",
                  alignClass,
                )}
              />
              {suffix && (
                <span className="shrink-0 text-[length:var(--tone-text-sm)] text-[var(--tone-ink-muted)] select-none">
                  {suffix}
                </span>
              )}
            </div>
            {layout === "stacked" ? (
              <div className="flex w-7 shrink-0 flex-col divide-y divide-[var(--tone-border)] border-s border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] [@media(hover:none),(pointer:coarse)]:w-11">
                <BaseNumberField.Increment
                  aria-label={isZh ? "增加数值" : "Increase value"}
                  className="tone-pressable tone-press-icon tone-focus flex flex-1 cursor-pointer items-center justify-center text-[var(--tone-ink-secondary)] hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-ink)] active:bg-[var(--tone-bg-active)] disabled:cursor-not-allowed disabled:opacity-[var(--tone-opacity-disabled,0.45)] [@media(hover:none),(pointer:coarse)]:min-h-[24px]"
                >
                  <ChevronUp size={11} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                </BaseNumberField.Increment>
                <BaseNumberField.Decrement
                  aria-label={isZh ? "减少数值" : "Decrease value"}
                  className="tone-pressable tone-press-icon tone-focus flex flex-1 cursor-pointer items-center justify-center text-[var(--tone-ink-secondary)] hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-ink)] active:bg-[var(--tone-bg-active)] disabled:cursor-not-allowed disabled:opacity-[var(--tone-opacity-disabled,0.45)] [@media(hover:none),(pointer:coarse)]:min-h-[24px]"
                >
                  <ChevronDown size={11} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                </BaseNumberField.Decrement>
              </div>
            ) : (
              <BaseNumberField.Increment
                aria-label={isZh ? "增加数值" : "Increase value"}
                className={toneCn(
                  "tone-pressable tone-press-icon tone-focus inline-flex shrink-0 cursor-pointer items-center justify-center border-s border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] text-[var(--tone-ink-secondary)] hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-ink)] active:bg-[var(--tone-bg-active)] disabled:cursor-not-allowed disabled:opacity-[var(--tone-opacity-disabled,0.45)]",
                  btnWidthClass,
                )}
              >
                <Plus size={13} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
              </BaseNumberField.Increment>
            )}
          </BaseNumberField.Group>
        </BaseNumberField.Root>
        <ToneCollapse open={showInlineError} unmountOnExit>
          <p
            id={errorId}
            role="alert"
            className="flex items-center gap-1.5 pt-1 text-[length:var(--tone-text-sm)] font-medium text-[var(--tone-danger-ink)]"
          >
            <AlertCircle size={12} strokeWidth={1.5} absoluteStrokeWidth className="shrink-0" />
            <span>{errorMessage ?? lastErrorRef.current}</span>
          </p>
        </ToneCollapse>
      </div>
    );
  },
);

ToneNumberField.displayName = "ToneNumberField";

export const NumberField = ToneNumberField;
export type NumberFieldProps = ToneNumberFieldProps;
