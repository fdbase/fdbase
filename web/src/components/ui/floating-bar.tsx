"use client";
/* @tone-ui-primitive */

import { X } from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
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
import { TonePortal } from "@/lib/tone-portal";
import { ToneGlassSurfaceProvider, useToneLocale, useToneMotionMode } from "@/lib/tone-runtime";
import { ToneRollingNumber } from "@/components/ui/rolling-number";

/**
 * Floating bottom selection/action dock (pure CSS refined overlay glass).
 */
export function ToneFloatingBar({
  open,
  count,
  label,
  onClear,
  children,
  position = "inline",
  locale: localeProp,
  className = "",
}: {
  open: boolean;
  count?: number;
  label?: string;
  onClear?: () => void;
  children?: React.ReactNode;
  position?: "fixed" | "inline";
  locale?: ToneLocale;
  className?: string;
}) {
  const locale = useToneLocale(localeProp);
  const isZh = locale === "zh";
  const motionMode = useToneMotionMode();
  const reduced = motionMode !== "normal";
  const enterTx = resolveToneTransition(
    { ...TONE_SPRING_SNAPPY, opacity: TONE_ENTER_TRANSITION },
    motionMode,
  );
  const exitTx = resolveToneTransition(TONE_EXIT_TRANSITION, motionMode);
  const barNode = (
    <AnimatePresence>
      {open && (
        <motion.div
          key="floating-bar"
          data-tone-glass-host=""
          data-tone-glass-surface="true"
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
            "tone-glass-floating inline-flex flex-wrap items-center gap-2 overflow-visible rounded-[var(--tone-radius-lg)] border px-3 py-1.5 text-[length:var(--tone-text-sm)] text-[var(--tone-ink)]",
            position === "fixed"
              ? "fixed bottom-[calc(5rem+var(--tone-safe-bottom))] left-1/2 z-[var(--tone-z-dock)] -translate-x-1/2"
              : "relative",
            className,
          )}
        >
          <ToneGlassSurfaceProvider tier="floating">
            {count !== undefined && (
              <span className="inline-flex items-center gap-1.5 pr-1 font-medium text-[var(--tone-ink)]">
                <span className="inline-flex h-5 min-w-5 items-center justify-center rounded-[var(--tone-radius-sm)] bg-[var(--tone-primary)] px-1.5 text-[length:var(--tone-text-xs)] font-semibold text-[var(--tone-ink-on-primary)]">
                  <ToneRollingNumber value={count} />
                </span>
                {label && <span>{label}</span>}
              </span>
            )}
            {children}
            {onClear && (
              <button
                type="button"
                aria-label={isZh ? "清除选择" : "Clear selection"}
                onClick={onClear}
                className="tone-pressable tone-focus tone-touch-target inline-flex h-6 w-6 cursor-pointer items-center justify-center rounded-[var(--tone-radius-sm)] text-[var(--tone-ink-muted)] hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-ink)]"
              >
                <X size={13} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
              </button>
            )}
          </ToneGlassSurfaceProvider>
        </motion.div>
      )}
    </AnimatePresence>
  );

  if (position === "fixed") {
    return <TonePortal>{barNode}</TonePortal>;
  }
  return barNode;
}
