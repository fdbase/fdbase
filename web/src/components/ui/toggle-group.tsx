"use client";
/* @tone-ui-primitive */

import { Toggle as BaseToggle } from "@base-ui/react/toggle";
import { ToggleGroup as BaseToggleGroup } from "@base-ui/react/toggle-group";
import { AnimatePresence, LayoutGroup, m as motion } from "motion/react";
import * as React from "react";
import { toneCn } from "@/lib/tone-cn";
import { isToneZhLocale, type ToneLocale, triggerToneSound } from "@/lib/tone-format";
import {
  resolveToneTransition,
  TONE_DURATIONS,
  TONE_EASE_OUT,
  TONE_EXIT_TRANSITION,
  TONE_PRESS,
  TONE_SPRING_SNAPPY,
  TONE_SPRING_TACTILE,
} from "@/lib/tone-motion";
import { triggerToneHaptic, useToneLocale, useToneMotionMode } from "@/lib/tone-runtime";

export interface ToneToggleGroupOption<T extends string = string> {
  value: T;
  label?: React.ReactNode;
  icon?: React.ReactNode;
  title?: string;
  ariaLabel?: string;
  disabled?: boolean;
}

export interface ToneToggleGroupProps<T extends string = string> extends Omit<
  React.HTMLAttributes<HTMLDivElement>,
  "defaultValue" | "onChange" | "children" | "className"
> {
  ref?: React.Ref<HTMLDivElement>;
  items?: ReadonlyArray<ToneToggleGroupOption<T>>;
  value?: ReadonlyArray<T>;
  defaultValue?: ReadonlyArray<T>;
  onValueChange?: (value: T[]) => void;
  multiple?: boolean;
  orientation?: "horizontal" | "vertical";
  variant?: "default" | "outline";
  size?: "sm" | "md" | "lg";
  sound?: boolean;
  disabled?: boolean;
  ariaLabel?: string;
  "aria-label"?: string;
  locale?: ToneLocale;
  className?: string;
  children?: React.ReactNode;
}

/**
 * Single or multi-selection tactile keycap toggle group powered by `@base-ui/react/toggle-group`.
 * Features a magnetic hover indicator, spring sliding pill in single-select mode,
 * and tactile pop-in keycaps in multi-select mode.
 */
export function ToneToggleGroup<T extends string = string>({
  ref,
  items,
  value: controlledValue,
  defaultValue,
  onValueChange,
  multiple = false,
  orientation = "horizontal",
  variant = "default",
  size = "sm",
  sound = true,
  disabled = false,
  ariaLabel,
  "aria-label": ariaLabelAttr,
  locale: localeProp,
  className = "",
  style,
  children,
  ...rest
}: ToneToggleGroupProps<T>) {
  const locale = useToneLocale(localeProp);
  const isZh = isToneZhLocale(locale);
  const resolvedAriaLabel = ariaLabelAttr ?? ariaLabel ?? (isZh ? "切换按钮组" : "Toggle group");
  const groupId = React.useId();
  const motionMode = useToneMotionMode();
  const reduced = motionMode !== "normal";

  const [uncontrolledValue, setUncontrolledValue] = React.useState<ReadonlyArray<T>>(
    defaultValue ?? [],
  );
  const [hoveredVal, setHoveredVal] = React.useState<string | null>(null);
  const [pressedVal, setPressedVal] = React.useState<string | null>(null);
  const [interacted, setInteracted] = React.useState(false);

  const isControlled = controlledValue !== undefined;
  const activeValues = isControlled ? controlledValue : uncontrolledValue;

  React.useEffect(() => {
    if (pressedVal === null) return;
    const clear = () => setPressedVal(null);
    window.addEventListener("pointerup", clear, { passive: true });
    window.addEventListener("pointercancel", clear, { passive: true });
    return () => {
      window.removeEventListener("pointerup", clear);
      window.removeEventListener("pointercancel", clear);
    };
  }, [pressedVal]);

  React.useEffect(() => {
    if (disabled) {
      setHoveredVal(null);
      setPressedVal(null);
    }
  }, [disabled]);

  const itemSizeClass =
    size === "sm"
      ? "h-[var(--tone-control-h-sm)] px-3 text-[length:var(--tone-text-sm)]"
      : size === "lg"
        ? "h-[var(--tone-control-h-lg)] px-4.5 text-[length:var(--tone-text-base)]"
        : "h-[var(--tone-control-h-md)] px-3.5 text-[length:var(--tone-text-caption)]";

  const hoverSpring = resolveToneTransition(TONE_SPRING_SNAPPY, motionMode);
  const activeSpring = resolveToneTransition(TONE_SPRING_TACTILE, motionMode);
  const exitTx = resolveToneTransition(TONE_EXIT_TRANSITION, motionMode);
  const contentPulseTx = resolveToneTransition(
    { duration: TONE_DURATIONS.surface, ease: TONE_EASE_OUT },
    motionMode,
  );

  return (
    <LayoutGroup id={groupId}>
      <BaseToggleGroup
        {...rest}
        ref={ref}
        value={controlledValue}
        defaultValue={defaultValue}
        multiple={multiple}
        orientation={orientation}
        disabled={disabled}
        aria-label={resolvedAriaLabel}
        onMouseLeave={(e) => {
          setHoveredVal(null);
          rest.onMouseLeave?.(e);
        }}
        onValueChange={(next) => {
          const typedNext = next as T[];
          setInteracted(true);
          if (!isControlled) setUncontrolledValue(typedNext);
          triggerToneHaptic("selection");
          if (sound) triggerToneSound("tick");
          onValueChange?.(typedNext);
        }}
        style={{ fontFamily: "var(--tone-font-sans)", ...style }}
        className={toneCn(
          "relative isolate inline-flex items-center gap-1 rounded-[var(--tone-radius-md)] py-0.5",
          variant === "outline"
            ? "border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] px-1 shadow-[var(--tone-shadow-xs)]"
            : "bg-transparent",
          orientation === "vertical" ? "flex-col items-stretch" : "flex-row",
          disabled && "opacity-[var(--tone-opacity-disabled,0.45)]",
          className,
        )}
      >
        {items
          ? items.map((item) => {
              const isItemDisabled = Boolean(disabled || item.disabled);
              const isSelected = activeValues.includes(item.value);
              const isHovered = hoveredVal === item.value && !isSelected && !isItemDisabled;
              const isDown = pressedVal === item.value && !isItemDisabled;

              return (
                <BaseToggle
                  key={item.value}
                  value={item.value}
                  disabled={isItemDisabled}
                  title={item.title}
                  aria-label={item.ariaLabel}
                  onMouseEnter={() => {
                    if (!isItemDisabled) setHoveredVal(item.value);
                  }}
                  onPointerDown={(e) => {
                    if (!isItemDisabled && e.button === 0) setPressedVal(item.value);
                  }}
                  style={{
                    transform: !reduced && isDown ? `scale(${TONE_PRESS.icon})` : undefined,
                  }}
                  className={toneCn(
                    "tone-focus tone-touch-target relative inline-flex items-center justify-center gap-1.5 rounded-[var(--tone-radius-sm)] border border-transparent bg-transparent font-medium whitespace-nowrap text-[var(--tone-ink-secondary)] transition-[color,transform] select-none hover:text-[var(--tone-ink)] data-[pressed]:text-[var(--tone-ink)]",
                    isDown
                      ? "duration-[var(--tone-dur-press-in)] ease-[var(--tone-ease-out)]"
                      : "duration-[var(--tone-dur-press-out)] ease-[var(--tone-ease-press-release)]",
                    isItemDisabled
                      ? disabled
                        ? "cursor-not-allowed"
                        : "cursor-not-allowed opacity-[var(--tone-opacity-disabled,0.45)]"
                      : "cursor-pointer",
                    itemSizeClass,
                  )}
                >
                  {isHovered && (
                    <motion.span
                      layoutId={reduced ? undefined : `${groupId}-hover`}
                      layoutDependency={hoveredVal}
                      transition={hoverSpring}
                      aria-hidden="true"
                      className="pointer-events-none absolute inset-0 rounded-[var(--tone-radius-sm)] bg-[var(--tone-bg-hover)]"
                    />
                  )}

                  {multiple ? (
                    <AnimatePresence initial={false}>
                      {isSelected && (
                        <motion.span
                          key={`${item.value}-cap`}
                          aria-hidden="true"
                          initial={
                            motionMode === "instant"
                              ? false
                              : reduced
                                ? { opacity: 0 }
                                : { opacity: 0, scale: 0.82 }
                          }
                          animate={reduced ? { opacity: 1 } : { opacity: 1, scale: 1 }}
                          exit={
                            motionMode === "instant"
                              ? undefined
                              : reduced
                                ? { opacity: 0, transition: exitTx }
                                : { opacity: 0, scale: 0.86, transition: exitTx }
                          }
                          transition={activeSpring}
                          className="tone-glass-pill-active tone-corner-apple pointer-events-none absolute inset-0 rounded-[var(--tone-radius-sm)]"
                        />
                      )}
                    </AnimatePresence>
                  ) : (
                    isSelected && (
                      <motion.span
                        key="single-active"
                        layoutId={reduced ? undefined : `${groupId}-active`}
                        layoutDependency={activeValues[0] ?? ""}
                        transition={activeSpring}
                        aria-hidden="true"
                        className="tone-glass-pill-active tone-corner-apple pointer-events-none absolute inset-0 rounded-[var(--tone-radius-sm)]"
                      />
                    )
                  )}

                  <motion.span
                    animate={
                      reduced || !interacted
                        ? { scale: 1 }
                        : isSelected
                          ? { scale: [0.9, 1.06, 1] }
                          : { scale: 1 }
                    }
                    transition={contentPulseTx}
                    className="relative z-10 inline-flex items-center justify-center gap-1.5"
                  >
                    {item.icon && <span className="inline-flex shrink-0">{item.icon}</span>}
                    {item.label !== undefined && <span>{item.label}</span>}
                  </motion.span>
                </BaseToggle>
              );
            })
          : children}
      </BaseToggleGroup>
    </LayoutGroup>
  );
}

export const ToggleGroup = ToneToggleGroup;
export type ToggleGroupOption<T extends string = string> = ToneToggleGroupOption<T>;
export type ToggleGroupProps<T extends string = string> = ToneToggleGroupProps<T>;
