"use client";
/* @tone-ui-primitive */

import { AnimatePresence, m as motion } from "motion/react";
import * as React from "react";
import { isToneZhLocale, type ToneLocale, triggerToneSound } from "@/lib/tone-format";
import { ToneIconCopy } from "@/components/ui/icons";
import {
  resolveToneTransition,
  TONE_ENTER_TRANSITION,
  TONE_EXIT_TRANSITION,
} from "@/lib/tone-motion";
import { triggerToneHaptic, useToneLocale, useToneMotionMode } from "@/lib/tone-runtime";
import { ToneButton, type ToneButtonSize, type ToneButtonVariant } from "@/components/ui/button";

export function ToneCopyButton({
  ref,
  value,
  label,
  copiedLabel,
  failedLabel,
  variant = "secondary",
  size = "sm",
  sound = true,
  onCopied,
  onCopyError,
  onClick,
  onMouseEnter,
  onMouseLeave,
  locale: localeProp,
  className = "",
  ...rest
}: Omit<React.ButtonHTMLAttributes<HTMLButtonElement>, "value" | "children"> & {
  ref?: React.Ref<HTMLButtonElement>;
  value: string;
  label?: string;
  copiedLabel?: string;
  failedLabel?: string;
  variant?: ToneButtonVariant;
  size?: ToneButtonSize;
  sound?: boolean;
  onCopied?: () => void;
  onCopyError?: () => void;
  locale?: ToneLocale;
  className?: string;
}) {
  const locale = useToneLocale(localeProp);
  const isZh = isToneZhLocale(locale);
  const motionMode = useToneMotionMode();
  const reduced = motionMode !== "normal";
  const enterTx = resolveToneTransition(TONE_ENTER_TRANSITION, motionMode);
  const exitTx = resolveToneTransition(TONE_EXIT_TRANSITION, motionMode);
  const [copied, setCopied] = React.useState(false);
  const [failed, setFailed] = React.useState(false);
  const [hovered, setHovered] = React.useState(false);
  const timerRef = React.useRef<number | null>(null);

  React.useEffect(() => {
    return () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    };
  }, []);

  const handleCopy = async (e: React.MouseEvent<HTMLButtonElement>) => {
    onClick?.(e);
    let ok = false;
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      try {
        await navigator.clipboard.writeText(value);
        ok = true;
      } catch {
        ok = false;
      }
    }
    if (!ok && typeof document !== "undefined") {
      try {
        const ta = document.createElement("textarea");
        ta.value = value;
        ta.setAttribute("readonly", "");
        ta.style.position = "fixed";
        ta.style.top = "-9999px";
        ta.style.opacity = "0";
        document.body.appendChild(ta);
        ta.select();
        ok = document.execCommand("copy");
        ta.remove();
      } catch {
        ok = false;
      }
    }
    if (!ok) {
      setCopied(false);
      setFailed(true);
      if (sound) triggerToneSound("error");
      onCopyError?.();
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
      timerRef.current = window.setTimeout(() => setFailed(false), 1600);
      return;
    }
    setFailed(false);
    triggerToneHaptic("selection");
    if (sound) triggerToneSound("confirm");
    setCopied(true);
    onCopied?.();
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    timerRef.current = window.setTimeout(() => setCopied(false), 1600);
  };

  const resolvedCopiedLabel = copiedLabel ?? (isZh ? "已复制" : "Copied");
  const resolvedFailedLabel = failedLabel ?? (isZh ? "复制失败" : "Copy failed");
  const displayLabel = failed ? resolvedFailedLabel : copied ? resolvedCopiedLabel : (label ?? "");
  const iconSize =
    size === "xs" || size === "icon-xs" ? 12 : size === "lg" || size === "icon-lg" ? 16 : 14;
  const liveMessage = failed ? resolvedFailedLabel : copied ? resolvedCopiedLabel : "";

  return (
    <ToneButton
      ref={ref}
      variant={variant}
      size={size}
      data-copied={copied ? "true" : undefined}
      data-copy-error={failed ? "true" : undefined}
      onClick={handleCopy}
      onMouseEnter={(e) => {
        setHovered(true);
        onMouseEnter?.(e);
      }}
      onMouseLeave={(e) => {
        setHovered(false);
        onMouseLeave?.(e);
      }}
      aria-label={
        failed
          ? resolvedFailedLabel
          : copied
            ? resolvedCopiedLabel
            : (label ?? (isZh ? "复制" : "Copy"))
      }
      className={failed ? `text-[var(--tone-danger-ink)] ${className}`.trim() : className}
      {...rest}
    >
      <span className="sr-only" aria-live="polite">
        {liveMessage}
      </span>
      <ToneIconCopy size={iconSize} active={copied} hovered={hovered} />
      {(label || copiedLabel || failedLabel) && (
        <span className="relative inline-grid items-center justify-items-center overflow-hidden">
          {label && (
            <span
              aria-hidden="true"
              className="pointer-events-none invisible col-start-1 row-start-1 whitespace-nowrap select-none"
            >
              {label}
            </span>
          )}
          <span
            aria-hidden="true"
            className="pointer-events-none invisible col-start-1 row-start-1 whitespace-nowrap select-none"
          >
            {resolvedCopiedLabel}
          </span>
          {failed && (
            <span
              aria-hidden="true"
              className="pointer-events-none invisible col-start-1 row-start-1 whitespace-nowrap select-none"
            >
              {resolvedFailedLabel}
            </span>
          )}
          <AnimatePresence mode="popLayout" initial={false}>
            <motion.span
              key={displayLabel}
              initial={
                motionMode === "instant" ? false : reduced ? { opacity: 0 } : { opacity: 0, y: 4 }
              }
              animate={{ opacity: 1, y: 0 }}
              exit={
                motionMode === "instant"
                  ? undefined
                  : reduced
                    ? { opacity: 0, transition: exitTx }
                    : { opacity: 0, y: -4, transition: exitTx }
              }
              transition={enterTx}
              className="col-start-1 row-start-1 inline-block whitespace-nowrap"
            >
              {displayLabel}
            </motion.span>
          </AnimatePresence>
        </span>
      )}
    </ToneButton>
  );
}

ToneCopyButton.displayName = "ToneCopyButton";

export const CopyButton = ToneCopyButton;
