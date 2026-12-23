"use client";
/* @tone-ui-primitive */

import { Switch as BaseSwitch } from "@base-ui/react/switch";
import * as React from "react";
import { toneCn } from "@/lib/tone-cn";
import { isToneZhLocale, type ToneLocale, triggerToneSound } from "@/lib/tone-format";
import { triggerToneHaptic, useToneLocale } from "@/lib/tone-runtime";
import { useToneFieldContext, useToneFormError } from "@/components/ui/field";

export interface ToneSwitchProps extends Omit<
  React.HTMLAttributes<HTMLElement>,
  | "checked"
  | "defaultChecked"
  | "defaultValue"
  | "color"
  | "onChange"
  | "value"
  | "className"
  | "name"
  | "id"
  | "required"
  | "disabled"
> {
  checked?: boolean;
  defaultChecked?: boolean;
  onCheckedChange?: (checked: boolean) => void;
  label?: React.ReactNode;
  description?: React.ReactNode;
  tone?: "primary" | "accent";
  size?: "sm" | "md" | "lg";
  labelPosition?: "end" | "start";
  disabled?: boolean;
  haptic?: boolean;
  sound?: boolean;
  ariaLabel?: string;
  "aria-label"?: string;
  id?: string;
  name?: string;
  value?: string;
  required?: boolean;
  locale?: ToneLocale;
  "aria-invalid"?: React.AriaAttributes["aria-invalid"];
  "aria-describedby"?: string;
  "aria-labelledby"?: string;
  className?: string;
}

export const ToneSwitch = React.forwardRef<HTMLButtonElement, ToneSwitchProps>(function ToneSwitch(
  {
    checked: controlledChecked,
    defaultChecked = false,
    onCheckedChange,
    label,
    description,
    tone = "accent",
    size = "md",
    labelPosition = "end",
    disabled: disabledProp,
    haptic = true,
    sound = true,
    ariaLabel,
    "aria-label": ariaLabelKebab,
    id: idProp,
    name,
    value,
    required: requiredProp,
    locale: localeProp,
    "aria-invalid": ariaInvalidProp,
    "aria-describedby": ariaDescribedbyProp,
    "aria-labelledby": ariaLabelledbyProp,
    className = "",
    style,
    onPointerDown,
    onPointerMove,
    onPointerUp,
    onPointerCancel,
    ...rest
  },
  forwardedRef,
) {
  const isZh = isToneZhLocale(useToneLocale(localeProp));
  const fieldCtx = useToneFieldContext();
  const explicitAriaLabel = ariaLabelKebab ?? ariaLabel;
  const resolvedLabelledBy =
    ariaLabelledbyProp ?? (!label && !explicitAriaLabel ? fieldCtx?.labelId : undefined);
  const resolvedAriaLabel =
    explicitAriaLabel ??
    (label || resolvedLabelledBy || fieldCtx?.hasLabel
      ? undefined
      : isZh
        ? "开关"
        : "Toggle switch");
  const resolvedName = name ?? fieldCtx?.name;
  const formError = useToneFormError(resolvedName);
  const autoId = React.useId();
  const switchId = idProp ?? fieldCtx?.controlId ?? autoId;
  const effectiveDisabled = Boolean(disabledProp ?? fieldCtx?.disabled);
  const effectiveRequired = Boolean(requiredProp ?? fieldCtx?.required);
  const isAriaInvalid = ariaInvalidProp === true || ariaInvalidProp === "true";
  const hasError = isAriaInvalid || Boolean(fieldCtx?.invalid) || Boolean(!fieldCtx && formError);
  const describedBy =
    [ariaDescribedbyProp, fieldCtx?.descriptionId, fieldCtx?.errorId].filter(Boolean).join(" ") ||
    undefined;

  const [uncontrolledChecked, setUncontrolledChecked] = React.useState<boolean>(defaultChecked);
  const isControlled = controlledChecked !== undefined;
  const checked = isControlled ? controlledChecked : uncontrolledChecked;

  const dragRef = React.useRef<{
    active: boolean;
    pointerId: number;
    startX: number;
    moved: boolean;
  }>({ active: false, pointerId: -1, startX: 0, moved: false });
  const suppressClickRef = React.useRef(false);
  const suppressTimerRef = React.useRef<number | null>(null);

  React.useEffect(() => {
    return () => {
      if (suppressTimerRef.current !== null) {
        window.clearTimeout(suppressTimerRef.current);
      }
    };
  }, []);

  const commitChecked = React.useCallback(
    (next: boolean) => {
      if (effectiveDisabled) return;
      if (next !== checked) {
        if (haptic) triggerToneHaptic("selection");
        if (sound) triggerToneSound(next ? "toggle-on" : "toggle-off");
      }
      if (!isControlled) setUncontrolledChecked(next);
      onCheckedChange?.(next);
    },
    [checked, effectiveDisabled, haptic, isControlled, onCheckedChange, sound],
  );

  const sizeVars: React.CSSProperties =
    size === "sm"
      ? ({
          "--tone-switch-w": "34px",
          "--tone-switch-h": "18px",
          "--tone-switch-pad": "2px",
          "--tone-switch-thumb": "14px",
          "--tone-switch-travel": "16px",
        } as React.CSSProperties)
      : size === "lg"
        ? ({
            "--tone-switch-w": "48px",
            "--tone-switch-h": "26px",
            "--tone-switch-pad": "2px",
            "--tone-switch-thumb": "22px",
            "--tone-switch-travel": "22px",
          } as React.CSSProperties)
        : {};

  const control = (
    <BaseSwitch.Root
      {...rest}
      ref={forwardedRef}
      id={switchId}
      name={resolvedName}
      value={value}
      required={effectiveRequired}
      checked={checked}
      disabled={effectiveDisabled}
      data-tone={tone}
      data-size={size}
      aria-label={resolvedAriaLabel}
      aria-invalid={hasError || undefined}
      aria-describedby={describedBy}
      aria-labelledby={resolvedLabelledBy}
      onCheckedChange={(next) => {
        if (suppressClickRef.current) return;
        commitChecked(next);
      }}
      onPointerDown={(e) => {
        onPointerDown?.(e);
        if (effectiveDisabled) return;
        if (e.pointerType === "mouse" && e.button !== 0) return;
        dragRef.current = { active: true, pointerId: e.pointerId, startX: e.clientX, moved: false };
        try {
          e.currentTarget.setPointerCapture?.(e.pointerId);
        } catch {
          // Ignore synthetic pointer events
        }
      }}
      onPointerMove={(e) => {
        onPointerMove?.(e);
        const d = dragRef.current;
        if (!d.active || d.pointerId !== e.pointerId || effectiveDisabled) return;
        const dx = e.clientX - d.startX;
        if (Math.abs(dx) >= 8) {
          d.moved = true;
          const isRtl =
            typeof window !== "undefined" &&
            window.getComputedStyle(e.currentTarget).direction === "rtl";
          const next = isRtl ? dx < 0 : dx > 0;
          if (next !== checked) {
            suppressClickRef.current = true;
            if (suppressTimerRef.current !== null) {
              window.clearTimeout(suppressTimerRef.current);
            }
            suppressTimerRef.current = window.setTimeout(() => {
              suppressTimerRef.current = null;
              suppressClickRef.current = false;
            }, 250);
            commitChecked(next);
          }
        }
      }}
      onPointerUp={(e) => {
        onPointerUp?.(e);
        if (dragRef.current.pointerId === e.pointerId) {
          dragRef.current.active = false;
          try {
            if (e.currentTarget.hasPointerCapture?.(e.pointerId)) {
              e.currentTarget.releasePointerCapture?.(e.pointerId);
            }
          } catch {
            // Ignore synthetic pointer events
          }
        }
      }}
      onPointerCancel={(e) => {
        onPointerCancel?.(e);
        if (dragRef.current.pointerId === e.pointerId) {
          dragRef.current.active = false;
          try {
            if (e.currentTarget.hasPointerCapture?.(e.pointerId)) {
              e.currentTarget.releasePointerCapture?.(e.pointerId);
            }
          } catch {
            // Ignore synthetic pointer events
          }
        }
      }}
      style={{
        ...sizeVars,
        ...(hasError
          ? ({ "--tone-control-accent": "var(--tone-danger-solid)" } as React.CSSProperties)
          : tone === "primary"
            ? ({ "--tone-control-accent": "var(--tone-primary)" } as React.CSSProperties)
            : undefined),
        ...style,
      }}
      className={toneCn(
        "tone-switch tone-focus tone-touch-target relative inline-flex shrink-0 cursor-pointer touch-none items-center rounded-[var(--tone-radius-pill)] select-none",
        hasError && !checked && "ring-1 ring-[var(--tone-danger)]",
        effectiveDisabled &&
          (label
            ? "cursor-not-allowed"
            : "cursor-not-allowed opacity-[var(--tone-opacity-disabled,0.45)]"),
        !label && className,
      )}
    >
      <BaseSwitch.Thumb className="tone-switch-thumb pointer-events-none block rounded-full" />
    </BaseSwitch.Root>
  );

  if (!label) return control;

  const rowControlHeight =
    size === "sm" ? "18px" : size === "lg" ? "26px" : "var(--tone-switch-h, 22px)";
  return (
    <label
      htmlFor={switchId}
      aria-disabled={effectiveDisabled || undefined}
      data-disabled={effectiveDisabled ? "true" : undefined}
      data-multiline={description ? "true" : undefined}
      style={{ "--tone-control-size": rowControlHeight } as React.CSSProperties}
      className={toneCn(
        "tone-control-row select-none",
        labelPosition === "start" && "w-full justify-between",
        effectiveDisabled
          ? "cursor-not-allowed opacity-[var(--tone-opacity-disabled,0.45)]"
          : "cursor-pointer",
        className,
      )}
    >
      {labelPosition === "start" ? (
        <>
          <span className="tone-control-row-body flex flex-col gap-0.5">
            <span
              className={toneCn(
                "text-[length:var(--tone-text-caption)] leading-snug text-[var(--tone-ink)]",
                description ? "font-medium" : "font-normal",
              )}
            >
              {label}
            </span>
            {description && (
              <span className="text-[length:var(--tone-text-caption)] leading-snug text-[var(--tone-ink-muted)]">
                {description}
              </span>
            )}
          </span>
          <span className="tone-control-row-leading inline-flex shrink-0">{control}</span>
        </>
      ) : (
        <>
          <span className="tone-control-row-leading inline-flex shrink-0">{control}</span>
          <span className="tone-control-row-body flex flex-col gap-0.5">
            <span
              className={toneCn(
                "text-[length:var(--tone-text-caption)] leading-snug text-[var(--tone-ink)]",
                description ? "font-medium" : "font-normal",
              )}
            >
              {label}
            </span>
            {description && (
              <span className="text-[length:var(--tone-text-caption)] leading-snug text-[var(--tone-ink-muted)]">
                {description}
              </span>
            )}
          </span>
        </>
      )}
    </label>
  );
});

export const Switch = ToneSwitch;
