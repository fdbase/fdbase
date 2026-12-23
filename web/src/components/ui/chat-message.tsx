"use client";
/* @tone-ui-primitive */

import { RotateCcw } from "lucide-react";
import { AnimatePresence, m as motion } from "motion/react";
import * as React from "react";
import { toneCn } from "@/lib/tone-cn";
import type { ToneLocale } from "@/lib/tone-format";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { resolveToneTransition, TONE_DURATIONS, TONE_EASE_OUT } from "@/lib/tone-motion";
import { useToneLocale, useToneMotionMode } from "@/lib/tone-runtime";
import { ToneAlert } from "@/components/ui/alert";
import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { ToneCopyButton } from "@/components/ui/copy-button";

export interface ToneChatMessageProps {
  role: "user" | "assistant" | "system";
  content: React.ReactNode;
  /** Optional sender display name rendered above the message. */
  author?: React.ReactNode;
  /** Optional avatar element rendered alongside the message header/bubble. */
  avatar?: React.ReactNode;
  /** Optional metadata slot (e.g. reasoning panel, tool trace) rendered above assistant content. */
  meta?: React.ReactNode;
  /** Optional citations/sources slot rendered beneath assistant content. */
  citations?: React.ReactNode;
  timestamp?: string;
  streaming?: boolean;
  /** Lifecycle status for aborted or failed generations. */
  status?: "normal" | "error" | "aborted";
  /** Optional error copy shown when `status === "error"` or provided directly. */
  error?: React.ReactNode;
  /** Optional retry/regenerate callback rendered inline in the footer/error bar. */
  onRetry?: () => void;
  actions?: React.ReactNode;
  copyText?: string;
  locale?: ToneLocale;
  className?: string;
}

export function ToneChatMessage({
  role,
  content,
  author,
  avatar,
  meta,
  citations,
  timestamp,
  streaming = false,
  status = "normal",
  error,
  onRetry,
  actions,
  copyText,
  locale: localeProp,
  className = "",
}: ToneChatMessageProps) {
  const locale = useToneLocale(localeProp);
  const isZh = locale === "zh" || locale === "zh-tw";
  const motionMode = useToneMotionMode();
  const reduced = motionMode !== "normal";
  const enterTransition = resolveToneTransition(
    { duration: TONE_DURATIONS.surface, ease: TONE_EASE_OUT },
    motionMode,
  );

  if (role === "system") {
    return (
      <div
        role="note"
        data-slot="tone-chat-message"
        data-role="system"
        className={toneCn("flex justify-center", className)}
      >
        <div className="tone-wrap-phrase max-w-xl rounded-[var(--tone-radius-sm)] border border-[var(--tone-border-subtle)] bg-[var(--tone-bg-subtle)] px-3 py-1 text-center text-[length:var(--tone-text-sm)] text-[var(--tone-ink-muted)]">
          {content}
        </div>
      </div>
    );
  }

  if (role === "user") {
    const showUserFooter = Boolean(copyText || actions || timestamp);
    return (
      <motion.article
        data-slot="tone-chat-message"
        data-role="user"
        initial={reduced ? { opacity: 0 } : { opacity: 0, y: 8, scale: 0.98 }}
        animate={{ opacity: 1, y: 0, scale: 1 }}
        transition={enterTransition}
        className={toneCn("flex flex-col items-end gap-1.5", className)}
      >
        {(author || avatar) && (
          <div className="flex items-center gap-2 px-1 text-[length:var(--tone-text-sm)] text-[var(--tone-ink-muted)]">
            {author && (
              <span className="font-medium text-[var(--tone-ink-secondary)]">{author}</span>
            )}
            {avatar}
          </div>
        )}
        <div className="tone-wrap-phrase max-w-xl rounded-[var(--tone-radius-xl)] bg-[var(--tone-bg-subtle)] px-4 py-2.5 text-[length:var(--tone-text-base)] leading-relaxed text-[var(--tone-ink)]">
          {content}
        </div>
        {showUserFooter && (
          <div className="flex flex-wrap items-center justify-end gap-2 px-1 text-[length:var(--tone-text-sm)] text-[var(--tone-ink-muted)]">
            {copyText && <ToneCopyButton value={copyText} variant="ghost" size="sm" />}
            {actions}
            {timestamp && <span className="tone-tabular">{timestamp}</span>}
          </div>
        )}
      </motion.article>
    );
  }

  const hasError = status === "error" || Boolean(error);
  const showFooter = !streaming && Boolean(copyText || actions || timestamp || onRetry);

  return (
    <motion.article
      data-slot="tone-chat-message"
      data-role="assistant"
      data-status={status}
      aria-busy={streaming || undefined}
      initial={reduced ? { opacity: 0 } : { opacity: 0, y: 8 }}
      animate={{ opacity: 1, y: 0 }}
      transition={enterTransition}
      className={toneCn("space-y-2", className)}
    >
      {(author || avatar) && (
        <div className="flex items-center gap-2 text-[length:var(--tone-text-sm)] text-[var(--tone-ink-muted)]">
          {avatar}
          {author && <span className="font-medium text-[var(--tone-ink-secondary)]">{author}</span>}
        </div>
      )}

      {meta && <div className="w-full space-y-2">{meta}</div>}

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

      {status === "aborted" && !streaming && (
        <div>
          <ToneBadge tone="neutral">{isZh ? "已中止生成" : "Generation stopped"}</ToneBadge>
        </div>
      )}

      {hasError && !streaming && (
        <ToneAlert tone="destructive" locale={locale}>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span>
              {error ?? (isZh ? "生成失败，请重试。" : "Generation failed. Please retry.")}
            </span>
            {onRetry && (
              <ToneButton variant="secondary" size="sm" onClick={onRetry}>
                <RotateCcw size={12} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                <span>{isZh ? "重试" : "Retry"}</span>
              </ToneButton>
            )}
          </div>
        </ToneAlert>
      )}

      {citations && !streaming && <div className="pt-0.5">{citations}</div>}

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
            {onRetry && !hasError && (
              <ToneButton variant="ghost" size="sm" onClick={onRetry}>
                <RotateCcw size={12} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                <span>{isZh ? "重新生成" : "Regenerate"}</span>
              </ToneButton>
            )}
            {actions}
            {timestamp && (
              <span className="tone-tabular ms-auto text-[length:var(--tone-text-sm)]">
                {timestamp}
              </span>
            )}
          </motion.div>
        )}
      </AnimatePresence>
    </motion.article>
  );
}
