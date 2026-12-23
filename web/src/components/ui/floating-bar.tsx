"use client";
/* @tone-ui-primitive */

import { X } from "lucide-react";
import { AnimatePresence, m as motion } from "motion/react";
import * as React from "react";
import { toneCn } from "@/lib/tone-cn";
import type { ToneLocale } from "@/lib/tone-format";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import {
  resolveToneTransition,
  TONE_ENTER_TRANSITION,
  TONE_EXIT_TRANSITION,
  TONE_SPRING_SNAPPY,
} from "@/lib/tone-motion";
import { TonePortal, useModalStack } from "@/lib/tone-portal";
import { ToneGlassSurfaceProvider, useToneLocale, useToneMotionMode } from "@/lib/tone-runtime";
import { useToneVisualViewport } from "@/lib/tone-visual-viewport";
import { ToneButton } from "@/components/ui/button";
import { ToneRollingNumber } from "@/components/ui/rolling-number";

/**
 * Floating bottom selection/action dock (crisp solid paper overlay surface).
 */
export function ToneFloatingBar({
  open,
  count,
  label,
  onClear,
  dismissOnEscape = false,
  ariaLabel,
  children,
  position = "inline",
  bottomOffsetClassName,
  locale: localeProp,
  className = "",
}: {
  open: boolean;
  count?: number;
  label?: string;
  onClear?: () => void;
  /** Opt-in Escape dismissal for floating selection bars (default `false` so non-modal bars don't hijack Escape). */
  dismissOnEscape?: boolean;
  ariaLabel?: string;
  children?: React.ReactNode;
  position?: "fixed" | "inline";
  bottomOffsetClassName?: string;
  locale?: ToneLocale;
  className?: string;
}) {
  const locale = useToneLocale(localeProp);
  const isZh = locale === "zh" || locale === "zh-tw";
  const motionMode = useToneMotionMode();
  const reduced = motionMode !== "normal";
  useToneVisualViewport({ enabled: open && position === "fixed" });
  const enterTx = resolveToneTransition(
    { ...TONE_SPRING_SNAPPY, opacity: TONE_ENTER_TRANSITION },
    motionMode,
  );
  const exitTx = resolveToneTransition(TONE_EXIT_TRANSITION, motionMode);
  useModalStack(open && dismissOnEscape && Boolean(onClear), onClear, "floating");
  const barNode = (
    <AnimatePresence>
      {open && (
        <motion.div
          key="floating-bar"
          role="region"
          aria-label={ariaLabel ?? (isZh ? "浮动操作栏" : "Floating action bar")}
          data-tone-glass-host=""
          data-tone-glass-surface="true"
          data-tone-glass-radius="pill"
          initial={reduced ? { opacity: 0 } : { opacity: 0, y: 16, scale: 0.96 }}
          animate={{ opacity: 1, y: 0, scale: 1 }}
          exit={
            reduced
              ? { opacity: 0, transition: exitTx }
              : {
                  opacity: 0,
                  y: 10,
                  scale: 0.97,
                  transition: exitTx,
                }
          }
          transition={enterTx}
          className={toneCn(
            "tone-glass-floating inline-flex max-w-[calc(100vw-2rem)] flex-wrap items-center gap-2 overflow-visible rounded-[var(--tone-radius-pill)] border px-3 py-1.5 text-[length:var(--tone-text-sm)] text-[var(--tone-ink)]",
            position === "fixed"
              ? toneCn(
                  "fixed left-1/2 z-[var(--tone-z-dock)] -translate-x-1/2",
                  bottomOffsetClassName ??
                    "bottom-[max(calc(1.25rem+var(--tone-safe-bottom)),calc(1rem+var(--tone-keyboard-inset)))]",
                )
              : "relative",
            className,
          )}
        >
          <ToneGlassSurfaceProvider tier="floating">
            {count !== undefined && (
              <span className="inline-flex items-center gap-1.5 pe-1 font-medium text-[var(--tone-ink)]">
                <span className="inline-flex h-5 min-w-5 items-center justify-center rounded-[var(--tone-radius-pill)] bg-[var(--tone-primary)] px-1.5 text-[length:var(--tone-text-xs)] font-semibold text-[var(--tone-ink-on-primary)]">
                  <ToneRollingNumber value={count} />
                </span>
                {label && <span>{label}</span>}
              </span>
            )}
            {children}
            {onClear && (
              <ToneButton
                variant="ghost"
                size="icon-sm"
                aria-label={isZh ? "清除选择" : "Clear selection"}
                onClick={onClear}
                className="tone-overlay-close tone-touch-target h-6 w-6 rounded-[var(--tone-radius-pill)]"
              >
                <X size={13} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
              </ToneButton>
            )}
          </ToneGlassSurfaceProvider>
        </motion.div>
      )}
    </AnimatePresence>
  );

  if (position === "fixed") {
    return <TonePortal viewport>{barNode}</TonePortal>;
  }
  return barNode;
}

export const FloatingBar = ToneFloatingBar;
