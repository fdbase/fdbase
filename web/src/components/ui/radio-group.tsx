"use client";
/* @tone-ui-primitive */

import { Radio } from "@base-ui/react/radio";
import { RadioGroup as BaseRadioGroup } from "@base-ui/react/radio-group";
import { AlertCircle } from "lucide-react";
import { m as motion } from "motion/react";
import * as React from "react";
import { toneCn } from "@/lib/tone-cn";
import { isToneZhLocale, type ToneLocale, triggerToneSound } from "@/lib/tone-format";
import { resolveToneTransition, TONE_SPRING_TACTILE } from "@/lib/tone-motion";
import { triggerToneHaptic, useToneLocale, useToneMotionMode } from "@/lib/tone-runtime";
import { useToneFieldContext, useToneFormError } from "@/components/ui/field";
import { ToneCollapse } from "@/components/ui/presence";

export interface ToneRadioOption<T extends string = string> {
  value: T;
  label: string;
  description?: string;
  meta?: string;
  icon?: React.ReactNode;
  disabled?: boolean;
}

export interface ToneRadioGroupProps<T extends string = string> {
  value?: T;
  defaultValue?: T;
  onValueChange?: (val: T) => void;
  options: ReadonlyArray<ToneRadioOption<T>>;
  label?: string;
  variant?: "list" | "cards";
  orientation?: "vertical" | "horizontal";
  ariaLabel?: string;
  "aria-label"?: string;
  locale?: ToneLocale;
  haptic?: boolean;
  sound?: boolean;
  id?: string;
  name?: string;
  disabled?: boolean;
  required?: boolean;
  error?: string | boolean | null;
  "aria-invalid"?: React.AriaAttributes["aria-invalid"];
  "aria-describedby"?: string;
  "aria-labelledby"?: string;
  className?: string;
}

function ToneRadioGroupInner<T extends string = string>(
  {
    value: controlledValue,
    defaultValue,
    onValueChange,
    options,
    label,
    variant = "list",
    orientation = "vertical",
    ariaLabel,
    "aria-label": ariaLabelAttr,
    locale: localeProp,
    haptic = true,
    sound = true,
    id: idProp,
    name,
    disabled: disabledProp,
    required: requiredProp,
    error,
    "aria-invalid": ariaInvalidProp,
    "aria-describedby": ariaDescribedbyProp,
    "aria-labelledby": ariaLabelledbyProp,
    className = "",
  }: ToneRadioGroupProps<T>,
  forwardedRef: React.ForwardedRef<HTMLDivElement>,
) {
  const locale = useToneLocale(localeProp);
  const isZh = isToneZhLocale(locale);
  const fieldCtx = useToneFieldContext();
  const motionMode = useToneMotionMode();
  const dotTx = resolveToneTransition(TONE_SPRING_TACTILE, motionMode);
  const resolvedName = name ?? fieldCtx?.name;
  const formError = useToneFormError(resolvedName);
  const effectiveId = idProp ?? fieldCtx?.controlId;
  const effectiveDisabled = Boolean(disabledProp ?? fieldCtx?.disabled);
  const effectiveRequired = Boolean(requiredProp ?? fieldCtx?.required);
  const inheritedError = fieldCtx ? null : formError;
  const errorId = React.useId();
  const labelId = label ? `${errorId}-label` : undefined;
  const [uncontrolledValue, setUncontrolledValue] = React.useState<T | undefined>(
    () => defaultValue,
  );
  const isControlled = controlledValue !== undefined;
  const value = isControlled ? controlledValue : uncontrolledValue;

  const isAriaInvalid = ariaInvalidProp === true || ariaInvalidProp === "true";
  const hasError =
    Boolean(error) || isAriaInvalid || Boolean(fieldCtx?.invalid) || Boolean(inheritedError);
  const errorMessage =
    typeof error === "string" && error.length > 0 ? error : error === false ? null : inheritedError;
  const showInlineError = Boolean(errorMessage && errorMessage !== fieldCtx?.errorMessage);
  const lastErrorRef = React.useRef<string | null>(errorMessage);
  if (errorMessage) lastErrorRef.current = errorMessage;
  const resolvedLabelledBy =
    ariaLabelledbyProp ?? labelId ?? (fieldCtx?.hasLabel ? fieldCtx.labelId : undefined);
  const explicitAriaLabel = ariaLabelAttr ?? ariaLabel;
  const resolvedAriaLabel = resolvedLabelledBy
    ? undefined
    : (explicitAriaLabel ?? (isZh ? "单选组" : "Radio group"));
  const describedBy =
    [
      ariaDescribedbyProp,
      fieldCtx?.descriptionId,
      fieldCtx?.errorId,
      showInlineError ? errorId : undefined,
    ]
      .filter(Boolean)
      .join(" ") || undefined;

  return (
    <div className={toneCn("min-w-0", (label || showInlineError) && "space-y-2", className)}>
      {label && (
        <div
          id={labelId}
          style={{ fontFamily: "var(--tone-font-sans)" }}
          className="text-[length:var(--tone-text-caption)] font-medium text-[var(--tone-ink-secondary)]"
        >
          {label}
        </div>
      )}
      <BaseRadioGroup
        ref={forwardedRef}
        id={effectiveId}
        name={resolvedName}
        value={value}
        disabled={effectiveDisabled}
        required={effectiveRequired}
        onValueChange={(next) => {
          if (typeof next === "string") {
            if (haptic) triggerToneHaptic("selection");
            if (sound) triggerToneSound("tick");
            if (!isControlled) setUncontrolledValue(next as T);
            onValueChange?.(next as T);
          }
        }}
        aria-label={resolvedAriaLabel}
        aria-labelledby={resolvedLabelledBy}
        aria-describedby={describedBy}
        aria-invalid={hasError ? true : ariaInvalidProp}
        className={toneCn(
          variant === "cards"
            ? orientation === "horizontal"
              ? "grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3"
              : "space-y-2"
            : orientation === "horizontal"
              ? "flex flex-wrap items-center gap-4"
              : "space-y-2",
        )}
      >
        {options.map((opt) => {
          const checked = opt.value === value;
          const itemDisabled = Boolean(effectiveDisabled || opt.disabled);
          if (variant === "cards") {
            return (
              <Radio.Root
                key={opt.value}
                value={opt.value}
                disabled={itemDisabled}
                render={<button type="button" />}
                nativeButton={true}
                className={toneCn(
                  "tone-pressable tone-press-card tone-focus flex w-full justify-between gap-3 rounded-[var(--tone-radius-lg)] border px-3 py-[var(--tone-row-py)] text-start [@media(hover:none),(pointer:coarse)]:min-h-[44px]",
                  opt.description ? "items-start" : "items-center",
                  hasError
                    ? "border-[var(--tone-danger)] bg-[var(--tone-bg-surface)]"
                    : checked
                      ? "border-[var(--tone-accent-border)] bg-[var(--tone-bg-selected)]"
                      : "border-[var(--tone-border)] bg-[var(--tone-bg-surface)] hover:border-[var(--tone-border-hover)]",
                  itemDisabled
                    ? "cursor-not-allowed opacity-[var(--tone-opacity-disabled,0.45)]"
                    : "cursor-pointer",
                )}
              >
                <span
                  data-multiline={opt.description ? "true" : undefined}
                  style={
                    { "--tone-control-size": "var(--tone-radio-size, 16px)" } as React.CSSProperties
                  }
                  className="tone-control-row min-w-0 gap-2"
                >
                  {opt.icon && (
                    <span className="tone-control-row-leading inline-flex shrink-0 text-[var(--tone-ink-muted)]">
                      {opt.icon}
                    </span>
                  )}
                  <span className="tone-control-row-body min-w-0 space-y-0.5">
                    <span className="block text-[length:var(--tone-text-caption)] font-medium text-[var(--tone-ink)]">
                      {opt.label}
                    </span>
                    {opt.description && (
                      <span className="block text-[length:var(--tone-text-caption)] leading-relaxed text-[var(--tone-ink-muted)]">
                        {opt.description}
                      </span>
                    )}
                  </span>
                </span>
                <span className="flex shrink-0 items-center gap-2 self-center">
                  {opt.meta && (
                    <span className="tone-tabular text-[length:var(--tone-text-sm)] font-medium text-[var(--tone-ink-muted)]">
                      {opt.meta}
                    </span>
                  )}
                  <span
                    className={toneCn(
                      "inline-flex h-[var(--tone-radio-size,16px)] w-[var(--tone-radio-size,16px)] items-center justify-center rounded-full border transition-colors duration-[var(--tone-dur-micro)] ease-[var(--tone-ease-out)]",
                      checked
                        ? "border-[var(--tone-control-accent,var(--tone-accent))] bg-[var(--tone-control-accent,var(--tone-accent))] shadow-[var(--tone-bevel-solid)]"
                        : hasError
                          ? "border-[var(--tone-danger)] bg-[var(--tone-bg-surface)]"
                          : "border-[var(--tone-border-control)] bg-[var(--tone-bg-surface)] shadow-[var(--tone-input-trough)]",
                    )}
                  >
                    <Radio.Indicator
                      keepMounted
                      className="inline-flex items-center justify-center"
                    >
                      <motion.span
                        initial={false}
                        animate={{ scale: checked ? 1 : 0, opacity: checked ? 1 : 0 }}
                        transition={dotTx}
                        className="h-1.5 w-1.5 rounded-full bg-[var(--tone-ink-on-accent)]"
                      />
                    </Radio.Indicator>
                  </span>
                </span>
              </Radio.Root>
            );
          }

          return (
            <Radio.Root
              key={opt.value}
              value={opt.value}
              disabled={itemDisabled}
              data-multiline={opt.description ? "true" : undefined}
              style={
                { "--tone-control-size": "var(--tone-radio-size, 16px)" } as React.CSSProperties
              }
              render={<button type="button" />}
              nativeButton={true}
              className={toneCn(
                "tone-control-row tone-pressable tone-focus group rounded-[var(--tone-radius-md)] px-1.5 py-1 text-start text-[length:var(--tone-text-caption)] transition-colors duration-[var(--tone-dur-micro)] ease-[var(--tone-ease-out)] [@media(hover:none),(pointer:coarse)]:min-h-[44px]",
                opt.description ? "font-medium" : "font-normal",
                itemDisabled
                  ? "cursor-not-allowed text-[var(--tone-ink-disabled)]"
                  : "cursor-pointer text-[var(--tone-ink)] hover:bg-[var(--tone-bg-hover)]",
              )}
            >
              <span
                className={toneCn(
                  "tone-control-row-leading inline-flex h-[var(--tone-radio-size,16px)] w-[var(--tone-radio-size,16px)] shrink-0 items-center justify-center rounded-full border transition-[border-color,background-color,box-shadow] duration-[var(--tone-dur-micro)] ease-[var(--tone-ease-out)]",
                  checked
                    ? "border-[var(--tone-control-accent,var(--tone-accent))] bg-[var(--tone-control-accent,var(--tone-accent))] shadow-[var(--tone-bevel-solid)]"
                    : hasError
                      ? "border-[var(--tone-danger)] bg-[var(--tone-bg-surface)]"
                      : "border-[var(--tone-border-control)] bg-[var(--tone-bg-surface)] shadow-[var(--tone-input-trough)] group-hover:border-[var(--tone-border-hover)]",
                )}
              >
                <Radio.Indicator keepMounted className="inline-flex items-center justify-center">
                  <motion.span
                    initial={false}
                    animate={{ scale: checked ? 1 : 0, opacity: checked ? 1 : 0 }}
                    transition={dotTx}
                    className="h-1.5 w-1.5 rounded-full bg-[var(--tone-ink-on-accent)]"
                  />
                </Radio.Indicator>
              </span>
              <span className="tone-control-row-body min-w-0">
                <span className="flex items-center gap-1.5">
                  {opt.icon && (
                    <span className="inline-flex shrink-0 text-[var(--tone-ink-muted)]">
                      {opt.icon}
                    </span>
                  )}
                  <span>{opt.label}</span>
                </span>
                {opt.description && (
                  <span className="block text-[length:var(--tone-text-caption)] font-normal text-[var(--tone-ink-muted)]">
                    {opt.description}
                  </span>
                )}
              </span>
            </Radio.Root>
          );
        })}
      </BaseRadioGroup>
      <ToneCollapse open={showInlineError} unmountOnExit>
        <p
          id={errorId}
          role="alert"
          className="flex items-center gap-1.5 text-[length:var(--tone-text-sm)] font-medium text-[var(--tone-danger-ink)]"
        >
          <AlertCircle size={12} strokeWidth={1.5} absoluteStrokeWidth className="shrink-0" />
          <span>{errorMessage ?? lastErrorRef.current}</span>
        </p>
      </ToneCollapse>
    </div>
  );
}

export const ToneRadioGroup = React.forwardRef(ToneRadioGroupInner) as <T extends string = string>(
  props: ToneRadioGroupProps<T> & { ref?: React.Ref<HTMLDivElement> },
) => React.ReactElement;

export const RadioGroup = ToneRadioGroup;
export type RadioOption<T extends string = string> = ToneRadioOption<T>;
export type RadioGroupProps<T extends string = string> = ToneRadioGroupProps<T>;
