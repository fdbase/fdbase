"use client";
/* @tone-ui-primitive */

import { AnimatePresence, motion } from "motion/react";
import * as React from "react";
import { toneCn } from "@/lib/tone-cn";
import { resolveToneTransition, TONE_DURATIONS, TONE_EASE_OUT } from "@/lib/tone-motion";
import { useToneMotionMode } from "@/lib/tone-runtime";
import { ToneCopyButton } from "@/components/ui/copy-button";

export function ToneChatMessage({
  role,
  content,
  timestamp,
  streaming = false,
  actions,
  copyText,
  className = "",
}: {
  role: "user" | "assistant";
  content: React.ReactNode;
  timestamp?: string;
  streaming?: boolean;
  actions?: React.ReactNode;
  copyText?: string;
  className?: string;
}) {
  const motionMode = useToneMotionMode();
  const reduced = motionMode !== "normal";
  const enterTransition = resolveToneTransition(
    { duration: TONE_DURATIONS.surface, ease: TONE_EASE_OUT },
    motionMode,
  );

  if (role === "user") {
    return (
      <motion.div
        initial={reduced ? { opacity: 0 } : { opacity: 0, y: 8, scale: 0.98 }}
        animate={{ opacity: 1, y: 0, scale: 1 }}
        transition={enterTransition}
        className={toneCn("flex justify-end", className)}
      >
        <div className="tone-wrap-phrase max-w-xl rounded-[var(--tone-radius-xl)] bg-[var(--tone-bg-subtle)] px-4 py-2.5 text-[length:var(--tone-text-base)] leading-relaxed text-[var(--tone-ink)]">
          {content}
        </div>
      </motion.div>
    );
  }

  const showFooter = !streaming && Boolean(copyText || actions || timestamp);

  return (
    <motion.div
      initial={reduced ? { opacity: 0 } : { opacity: 0, y: 8 }}
      animate={{ opacity: 1, y: 0 }}
      transition={enterTransition}
      className={toneCn("space-y-2", className)}
    >
      <div className="tone-wrap-phrase text-[length:var(--tone-text-base)] leading-[1.7] text-[var(--tone-ink)]">
        {content}
        <AnimatePresence initial={false}>
          {streaming && (
            <motion.span
              key="stream-caret"
              aria-hidden="true"
              initial={{ opacity: 1 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              transition={resolveToneTransition(
                { duration: TONE_DURATIONS.pageExit, ease: TONE_EASE_OUT },
                motionMode,
              )}
              className="tone-stream-caret ms-1"
            />
          )}
        </AnimatePresence>
      </div>
      <AnimatePresence initial={false}>
        {showFooter && (
          <motion.div
            key="message-footer"
            initial={reduced ? { opacity: 0 } : { opacity: 0, y: 3 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0 }}
            transition={resolveToneTransition(
              { duration: TONE_DURATIONS.control, ease: TONE_EASE_OUT },
              motionMode,
            )}
            className="flex flex-wrap items-center gap-2 pt-0.5 text-[length:var(--tone-text-sm)] text-[var(--tone-ink-muted)]"
          >
            {copyText && <ToneCopyButton value={copyText} variant="ghost" size="sm" />}
            {actions}
            {timestamp && (
              <span className="tone-tabular ms-auto text-[length:var(--tone-text-sm)]">
                {timestamp}
              </span>
            )}
          </motion.div>
        )}
      </AnimatePresence>
    </motion.div>
  );
}
