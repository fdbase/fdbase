"use client";
/* @tone-ui-primitive */

import { Toggle as BaseToggle } from "@base-ui/react/toggle";
import { AnimatePresence, m as motion } from "motion/react";
import * as React from "react";
import { toneCn } from "@/lib/tone-cn";
import { triggerToneSound } from "@/lib/tone-format";
import {
  resolveToneTransition,
  TONE_DURATIONS,
  TONE_EASE_OUT,
  TONE_EXIT_TRANSITION,
  TONE_PRESS,
  TONE_SPRING_TACTILE,
} from "@/lib/tone-motion";
import { triggerToneHaptic, useToneMotionMode } from "@/lib/tone-runtime";

export type ToneToggleVariant = "default" | "outline" | "soft";
export type ToneToggleSize = "xs" | "sm" | "md" | "lg" | "icon" | "icon-sm" | "icon-lg";

export interface ToneToggleProps extends Omit<
  React.ButtonHTMLAttributes<HTMLButtonElement>,
  | "value"
  | "defaultValue"
  | "defaultChecked"
  | "color"
  | "onChange"
  | "children"
  | "className"
  | "style"
> {
  value?: string;
  pressed?: boolean;
  defaultPressed?: boolean;
  onPressedChange?: (pressed: boolean) => void;
  variant?: ToneToggleVariant;
  size?: ToneToggleSize;
  disabled?: boolean;
  haptic?: boolean;
  sound?: boolean;
  ariaLabel?: string;
  "aria-label"?: string;
  title?: string;
  className?: string;
  style?: React.CSSProperties;
  children?: React.ReactNode;
}

/**
 * Two-state pressable toggle button backed by `@base-ui/react/toggle`
 * with liquid droplet active surface, tactile press detent, and reduced-motion fallback.
 */
export const ToneToggle = React.forwardRef<HTMLButtonElement, ToneToggleProps>(function ToneToggle(
  {
    value,
    pressed: controlledPressed,
    defaultPressed = false,
    onPressedChange,
    variant = "default",
    size = "md",
    disabled = false,
    haptic = true,
    sound = true,
    ariaLabel,
    "aria-label": ariaLabelProp,
    title,
    className = "",
    style,
    onPointerDown,
    children,
    ...rest
  },
  ref,
) {
  const motionMode = useToneMotionMode();
  const reduced = motionMode !== "normal";
  const isIconSize = size === "icon" || size === "icon-sm" || size === "icon-lg";
  const pressScale = isIconSize ? TONE_PRESS.icon : TONE_PRESS.control;
  const fillTx = resolveToneTransition(TONE_SPRING_TACTILE, motionMode);
  const exitTx = resolveToneTransition(TONE_EXIT_TRANSITION, motionMode);
  const contentPulseTx = resolveToneTransition(
    { duration: TONE_DURATIONS.surface, ease: TONE_EASE_OUT },
    motionMode,
  );
  const [uncontrolledPressed, setUncontrolledPressed] = React.useState(defaultPressed);
  const [isPointerDown, setIsPointerDown] = React.useState(false);
  const [interacted, setInteracted] = React.useState(false);

  const isControlled = controlledPressed !== undefined;
  const isPressed = isControlled ? controlledPressed : uncontrolledPressed;

  const prevPressedRef = React.useRef(isPressed);
  React.useEffect(() => {
    if (isPressed !== prevPressedRef.current) {
      setInteracted(true);
      prevPressedRef.current = isPressed;
    }
  }, [isPressed]);

  React.useEffect(() => {
    if (!isPointerDown) return;
    const reset = () => setIsPointerDown(false);
    window.addEventListener("pointerup", reset, { passive: true });
    window.addEventListener("pointercancel", reset, { passive: true });
    return () => {
      window.removeEventListener("pointerup", reset);
      window.removeEventListener("pointercancel", reset);
    };
  }, [isPointerDown]);

  const sizeClass: Record<ToneToggleSize, string> = {
    xs: "h-[calc(var(--tone-control-h-sm)-4px)] px-2.5 text-[length:var(--tone-text-sm)] gap-1 rounded-[var(--tone-radius-sm)]",
    sm: "h-[var(--tone-control-h-sm)] px-3 text-[length:var(--tone-text-sm)] gap-1.5 rounded-[var(--tone-radius-md)]",
    md: "h-[var(--tone-control-h-md)] px-3.5 text-[length:var(--tone-text-caption)] gap-1.5 rounded-[var(--tone-radius-md)]",
    lg: "h-[var(--tone-control-h-lg)] px-4.5 text-[length:var(--tone-text-base)] gap-2 rounded-[var(--tone-radius-md)]",
    icon: "h-[var(--tone-control-h-md)] w-[var(--tone-control-h-md)] p-0 rounded-[var(--tone-radius-md)]",
    "icon-sm":
      "h-[var(--tone-control-h-sm)] w-[var(--tone-control-h-sm)] p-0 rounded-[var(--tone-radius-md)]",
    "icon-lg":
      "h-[var(--tone-control-h-lg)] w-[var(--tone-control-h-lg)] p-0 rounded-[var(--tone-radius-md)]",
  };

  const variantClass: Record<ToneToggleVariant, string> = {
    default:
      "border-transparent bg-transparent text-[var(--tone-ink-secondary)] hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-ink)] data-[pressed]:text-[var(--tone-ink)]",
    soft: "border-transparent bg-[var(--tone-secondary)] text-[var(--tone-ink-secondary)] hover:bg-[var(--tone-secondary-hover)] hover:text-[var(--tone-ink)] data-[pressed]:text-[var(--tone-ink)]",
    outline:
      "border-[var(--tone-border-strong)] bg-[var(--tone-bg-surface)] text-[var(--tone-ink-secondary)] hover:border-[var(--tone-border-hover)] hover:text-[var(--tone-ink)] data-[pressed]:border-transparent data-[pressed]:text-[var(--tone-ink)]",
  };

  return (
    <BaseToggle
      {...rest}
      ref={ref}
      value={value}
      pressed={controlledPressed}
      defaultPressed={defaultPressed}
      disabled={disabled}
      title={title}
      aria-label={ariaLabelProp ?? ariaLabel}
      onPointerDown={(e) => {
        if (!disabled && e.button === 0) setIsPointerDown(true);
        onPointerDown?.(e);
      }}
      onPressedChange={(next) => {
        if (!isControlled) setUncontrolledPressed(next);
        if (haptic) triggerToneHaptic("selection");
        if (sound) triggerToneSound(next ? "toggle-on" : "toggle-off");
        onPressedChange?.(next);
      }}
      style={{
        fontFamily: "var(--tone-font-sans)",
        transform: !reduced && isPointerDown && !disabled ? `scale(${pressScale})` : undefined,
        ...style,
      }}
      className={toneCn(
        "tone-focus tone-touch-target relative inline-flex items-center justify-center overflow-visible border font-medium whitespace-nowrap transition-[color,border-color,background-color,transform] select-none",
        isPointerDown
          ? "duration-[var(--tone-dur-press-in)] ease-[var(--tone-ease-out)]"
          : "duration-[var(--tone-dur-press-out)] ease-[var(--tone-ease-press-release)]",
        disabled
          ? "cursor-not-allowed opacity-[var(--tone-opacity-disabled,0.45)]"
          : "cursor-pointer",
        sizeClass[size],
        variantClass[variant],
        className,
      )}
    >
      <AnimatePresence initial={false}>
        {isPressed && (
          <motion.span
            key="tone-toggle-fill"
            aria-hidden="true"
            initial={
              motionMode === "instant"
                ? false
                : reduced
                  ? { opacity: 0 }
                  : { opacity: 0, scale: 0.84 }
            }
            animate={reduced ? { opacity: 1 } : { opacity: 1, scale: 1 }}
            exit={
              motionMode === "instant"
                ? undefined
                : reduced
                  ? { opacity: 0, transition: exitTx }
                  : { opacity: 0, scale: 0.9, transition: exitTx }
            }
            transition={fillTx}
            className="tone-glass-pill-active tone-corner-apple pointer-events-none absolute inset-0 rounded-[var(--tone-radius-md)]"
          />
        )}
      </AnimatePresence>

      <motion.span
        animate={
          reduced || !interacted
            ? { scale: 1 }
            : isPressed
              ? { scale: [0.92, 1.05, 1] }
              : { scale: [1.03, 0.97, 1] }
        }
        transition={contentPulseTx}
        className="relative z-10 inline-flex items-center justify-center gap-[inherit] [&_svg]:transition-transform [&_svg]:duration-[var(--tone-dur-control)] [&_svg]:ease-[var(--tone-ease-press-release)]"
      >
        {children}
      </motion.span>
    </BaseToggle>
  );
});

ToneToggle.displayName = "ToneToggle";

export const Toggle = ToneToggle;
export type ToggleProps = ToneToggleProps;
export type ToggleVariant = ToneToggleVariant;
export type ToggleSize = ToneToggleSize;
