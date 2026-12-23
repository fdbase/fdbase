"use client";
/* @tone-ui-primitive */

import { X } from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import type * as React from "react";
import { toneCn } from "@/lib/tone-cn";
import { isToneZhLocale, type ToneLocale } from "@/lib/tone-format";
import { TONE_ICON_STROKE, ToneIconCheck } from "@/components/ui/icons";
import {
  resolveToneTransition,
  TONE_DURATIONS,
  TONE_EASE_OUT,
  TONE_ENTER_TRANSITION,
  TONE_ERROR_SHAKE,
  TONE_EXIT_TRANSITION,
  TONE_PRESS,
  TONE_SPRING_SNAPPY,
} from "@/lib/tone-motion";
import { useToneGlassContext, useToneLocale, useToneMotionMode } from "@/lib/tone-runtime";
import { getToneButtonVariantClass, type ToneButtonVariant } from "@/components/ui/button";
import { ToneTextMorph } from "@/components/ui/presence";
import { ToneSpinner } from "@/components/ui/spinner";

export type ToneStatefulButtonStatus = "idle" | "loading" | "success" | "error";
export type ToneStatefulButtonVariant = Extract<
  ToneButtonVariant,
  "primary" | "secondary" | "accent" | "destructive"
>;

/**
 * Width-locked stateful button (idle -> loading -> success stroke draw -> idle)
 * with zero horizontal layout jitter across state transitions.
 */
export function ToneStatefulButton({
  ref,
  status = "idle",
  idleLabel,
  loadingLabel,
  successLabel,
  errorLabel,
  onClick,
  variant = "primary",
  size = "md",
  locale: localeProp,
  className = "",
  disabled,
  style,
  ...rest
}: Omit<
  React.ButtonHTMLAttributes<HTMLButtonElement>,
  "children" | "onClick" | "onAnimationStart" | "onDrag" | "onDragStart" | "onDragEnd"
> & {
  ref?: React.Ref<HTMLButtonElement>;
  status?: ToneStatefulButtonStatus;
  idleLabel: string;
  loadingLabel?: string;
  successLabel?: string;
  errorLabel?: string;
  onClick?: (e?: React.MouseEvent<HTMLButtonElement>) => void;
  variant?: ToneStatefulButtonVariant;
  size?: "sm" | "md" | "lg";
  locale?: ToneLocale;
  className?: string;
}) {
  const locale = useToneLocale(localeProp);
  const isZh = isToneZhLocale(locale);
  const motionMode = useToneMotionMode();
  const reduced = motionMode !== "normal";
  const springTx = resolveToneTransition(TONE_SPRING_SNAPPY, motionMode);
  const enterTx = resolveToneTransition(TONE_ENTER_TRANSITION, motionMode);
  const exitTx = resolveToneTransition(TONE_EXIT_TRANSITION, motionMode);
  const shakeTx = resolveToneTransition(TONE_ERROR_SHAKE.transition, motionMode);
  const resolvedLoadingLabel = loadingLabel ?? idleLabel;
  const resolvedSuccessLabel = successLabel ?? (isZh ? "已完成" : "Done");
  const resolvedErrorLabel = errorLabel ?? (isZh ? "重试" : "Retry");
  const label =
    status === "loading"
      ? resolvedLoadingLabel
      : status === "success"
        ? resolvedSuccessLabel
        : status === "error"
          ? resolvedErrorLabel
          : idleLabel;

  const glassCtx = useToneGlassContext();
  const effectiveVariant: ToneStatefulButtonVariant =
    status === "error" && (variant === "primary" || variant === "accent") ? "destructive" : variant;
  const variantCls = getToneButtonVariantClass(effectiveVariant, {
    insideFloating: glassCtx.isInsideFloating,
  });

  const sizeCls =
    size === "sm"
      ? "h-[var(--tone-control-h-sm)] px-3 text-[length:var(--tone-text-sm)]"
      : size === "lg"
        ? "h-[var(--tone-control-h-lg)] px-5 text-[length:var(--tone-text-base)]"
        : "h-[var(--tone-control-h-md)] px-4 text-[length:var(--tone-text-caption)]";

  const iconMotion =
    motionMode === "instant"
      ? {
          initial: false as const,
          animate: { opacity: 1 },
          exit: undefined,
          transition: enterTx,
        }
      : reduced
        ? {
            initial: { opacity: 0 },
            animate: { opacity: 1 },
            exit: { opacity: 0, transition: exitTx },
            transition: enterTx,
          }
        : {
            initial: { opacity: 0, scale: 0.65 },
            animate: { opacity: 1, scale: 1 },
            exit: { opacity: 0, scale: 0.65, transition: exitTx },
            transition: enterTx,
          };

  const isLoading = status === "loading";
  const isDisabled = Boolean(disabled) && !isLoading;
  const iconPx = size === "sm" ? 12 : size === "lg" ? 16 : 14;
  const spinnerSize = size === "sm" ? "xs" : size === "lg" ? "md" : "sm";

  return (
    <motion.button
      ref={ref}
      type="button"
      data-status={status}
      data-variant={effectiveVariant}
      data-size={size}
      data-disabled={isDisabled ? "true" : undefined}
      aria-busy={isLoading || undefined}
      animate={!reduced && status === "error" ? { x: TONE_ERROR_SHAKE.x } : { x: 0 }}
      whileTap={
        !reduced && !isLoading && !isDisabled
          ? {
              scale: TONE_PRESS.control,
              transition: { duration: TONE_DURATIONS.instant, ease: TONE_EASE_OUT },
            }
          : undefined
      }
      transition={{
        x: shakeTx,
        scale: springTx,
      }}
      disabled={isDisabled || isLoading}
      onClick={(e) => onClick?.(e)}
      style={{ fontFamily: "var(--tone-font-sans)", ...style }}
      className={toneCn(
        "tone-focus tone-touch-target relative inline-flex items-center justify-center overflow-visible rounded-[var(--tone-radius-md)] border font-medium whitespace-nowrap select-none transition-[background-color,border-color,color,box-shadow,opacity] duration-[var(--tone-dur-micro)] ease-[var(--tone-ease-out)]",
        isLoading
          ? "cursor-wait"
          : isDisabled
            ? "cursor-not-allowed opacity-[var(--tone-opacity-disabled,0.45)]"
            : "cursor-pointer",
        variantCls,
        sizeCls,
        className,
      )}
      {...rest}
    >
      <span className="sr-only" aria-live="polite">
        {status === "idle" ? "" : label}
      </span>
      <span className="relative inline-grid items-center justify-items-center">
        <span
          aria-hidden="true"
          className="pointer-events-none invisible col-start-1 row-start-1 inline-flex items-center justify-center gap-2 whitespace-nowrap select-none"
        >
          <span>{idleLabel}</span>
        </span>
        <span
          aria-hidden="true"
          className="pointer-events-none invisible col-start-1 row-start-1 inline-flex items-center justify-center gap-2 whitespace-nowrap select-none"
        >
          <span className="inline-block h-3.5 w-3.5 shrink-0" />
          <span>{resolvedLoadingLabel}</span>
        </span>
        <span
          aria-hidden="true"
          className="pointer-events-none invisible col-start-1 row-start-1 inline-flex items-center justify-center gap-2 whitespace-nowrap select-none"
        >
          <span className="inline-block h-3.5 w-3.5 shrink-0" />
          <span>{resolvedSuccessLabel}</span>
        </span>
        {(errorLabel !== undefined || status === "error") && (
          <span
            aria-hidden="true"
            className="pointer-events-none invisible col-start-1 row-start-1 inline-flex items-center justify-center gap-2 whitespace-nowrap select-none"
          >
            <span className="inline-block h-3.5 w-3.5 shrink-0" />
            <span>{resolvedErrorLabel}</span>
          </span>
        )}
        <span className="col-start-1 row-start-1 inline-flex items-center justify-center gap-2 whitespace-nowrap">
          <AnimatePresence mode="popLayout" initial={false}>
            {status === "loading" && (
              <motion.span
                key="spin"
                {...iconMotion}
                className="inline-flex h-3.5 w-3.5 shrink-0 items-center justify-center"
              >
                <ToneSpinner
                  size={spinnerSize}
                  role="presentation"
                  aria-hidden="true"
                  className="text-current"
                />
              </motion.span>
            )}
            {status === "success" && (
              <motion.span
                key="ok"
                {...iconMotion}
                className="inline-flex h-3.5 w-3.5 shrink-0 items-center justify-center"
              >
                <ToneIconCheck size={iconPx} active />
              </motion.span>
            )}
            {status === "error" && (
              <motion.span
                key="err"
                {...iconMotion}
                className="inline-flex h-3.5 w-3.5 shrink-0 items-center justify-center"
              >
                <X size={iconPx} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
              </motion.span>
            )}
          </AnimatePresence>
          <span className="inline-flex items-center">
            <ToneTextMorph text={label} />
          </span>
        </span>
      </span>
    </motion.button>
  );
}

ToneStatefulButton.displayName = "ToneStatefulButton";
