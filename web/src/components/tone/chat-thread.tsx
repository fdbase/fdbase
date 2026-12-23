"use client";

/* @tone-ui-primitive */

import { ToneGlass } from "@/components/ui/glass";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneAlert } from "@/components/ui/alert";
import { ToneBadge } from "@/components/ui/badge";
import { ToneCopyButton } from "@/components/ui/copy-button";
import { ToneSpinner } from "@/components/ui/spinner";
import { toneCn } from "@/lib/tone-cn";
import { isToneZhLocale, type ToneLocale, triggerToneSound } from "@/lib/tone-format";
import {
  resolveToneTransition,
  TONE_DURATIONS,
  TONE_EASE_OUT,
  TONE_REDUCED_TRANSITION,
  TONE_SPRING_SNAPPY,
} from "@/lib/tone-motion";
import { triggerToneHaptic, useToneLocale, useToneMotionMode } from "@/lib/tone-runtime";
import {
  ArrowDown,
  ChevronLeft,
  ChevronRight,
  Pencil,
  RotateCcw,
  Square,
  ThumbsDown,
  ThumbsUp,
} from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import * as React from "react";

export type ToneChatFeedback = "up" | "down" | null;

export interface ToneMessageBranch {
  current: number;
  total: number;
  onPrev?: () => void;
  onNext?: () => void;
  onChange?: (nextIndex: number) => void;
}

export interface ToneChatThreadMessage {
  id: string;
  role: "user" | "assistant" | "system";
  author?: string;
  timestamp?: string;
  content: React.ReactNode;
  copyText?: string;
  streaming?: boolean;
  status?: "normal" | "error" | "aborted";
  error?: string;
  branch?: ToneMessageBranch;
  feedback?: ToneChatFeedback;
  showFeedback?: boolean;
  onFeedback?: (value: ToneChatFeedback) => void;
  onRegenerate?: () => void;
  onEdit?: () => void;
  editLabel?: string;
  actions?: React.ReactNode;
  meta?: React.ReactNode;
}

export interface ToneChatThreadProps {
  messages: ReadonlyArray<ToneChatThreadMessage>;
  /** Stable identifier for the active conversation; changing it resets scroll stickiness to bottom. */
  threadKey?: string | null;
  streaming?: boolean;
  /** Optional handler to stop/abort an active streaming generation */
  onStop?: () => void;
  /** Custom label for the stop button */
  stopLabel?: string;
  /** Distance from bottom (px) before auto-stick pauses (default `64`) */
  stickThreshold?: number;
  emptyState?: React.ReactNode;
  onFeedback?: (messageId: string, value: ToneChatFeedback) => void;
  onRegenerate?: (messageId: string) => void;
  locale?: ToneLocale;
  className?: string;
  scrollClassName?: string;
}

export function ToneChatThread({
  messages,
  threadKey,
  streaming = false,
  onStop,
  stopLabel,
  stickThreshold = 64,
  emptyState,
  onFeedback,
  onRegenerate,
  locale: localeProp,
  className = "",
  scrollClassName = "",
}: ToneChatThreadProps) {
  const isZh = isToneZhLocale(useToneLocale(localeProp));
  const motionMode = useToneMotionMode();
  const reduced = motionMode !== "normal";

  const scrollRef = React.useRef<HTMLDivElement | null>(null);
  const contentRef = React.useRef<HTMLDivElement | null>(null);
  const pinnedRef = React.useRef(true);
  const lastScrollTopRef = React.useRef(0);
  const programmaticScrollUntilRef = React.useRef(0);
  const touchStartYRef = React.useRef<number | null>(null);
  const [isPinned, setIsPinned] = React.useState(true);
  const [internalFeedback, setInternalFeedback] = React.useState<Record<string, ToneChatFeedback>>(
    {},
  );

  const unpinImmediately = React.useCallback(() => {
    programmaticScrollUntilRef.current = 0;
    if (pinnedRef.current) {
      pinnedRef.current = false;
      setIsPinned(false);
    }
  }, []);

  const scrollToBottom = React.useCallback(
    (smooth = false) => {
      const el = scrollRef.current;
      if (!el) return;
      const useSmooth = smooth && !reduced;
      if (useSmooth && typeof performance !== "undefined") {
        programmaticScrollUntilRef.current = performance.now() + 700;
      } else {
        programmaticScrollUntilRef.current = 0;
      }
      el.scrollTo({
        top: el.scrollHeight,
        behavior: useSmooth ? "smooth" : "auto",
      });
      lastScrollTopRef.current = el.scrollTop;
      pinnedRef.current = true;
      setIsPinned(true);
    },
    [reduced],
  );

  const handleScroll = React.useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const prevTop = lastScrollTopRef.current;
    lastScrollTopRef.current = el.scrollTop;
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight;

    // During a programmatic smooth scroll-to-bottom animation, ignore intermediate distance frames
    // until either the bottom is reached or the user explicitly wheels/touches upward.
    if (programmaticScrollUntilRef.current > 0) {
      if (distance <= stickThreshold) {
        programmaticScrollUntilRef.current = 0;
        if (!pinnedRef.current) {
          pinnedRef.current = true;
          setIsPinned(true);
        }
        return;
      }
      if (
        typeof performance !== "undefined" &&
        performance.now() < programmaticScrollUntilRef.current
      ) {
        return;
      }
      programmaticScrollUntilRef.current = 0;
    }

    // Immediately unpin when user scrolls upward so high-frequency streaming never yanks them back
    if (el.scrollTop < prevTop - 2 && distance > 4) {
      unpinImmediately();
      return;
    }
    const nextPinned = distance <= stickThreshold;
    if (pinnedRef.current !== nextPinned) {
      pinnedRef.current = nextPinned;
      setIsPinned(nextPinned);
    }
  }, [stickThreshold, unpinImmediately]);

  const handleWheel = React.useCallback(
    (e: React.WheelEvent<HTMLDivElement>) => {
      if (e.deltaY < 0) {
        const el = scrollRef.current;
        if (el && el.scrollHeight > el.clientHeight) {
          unpinImmediately();
        }
      }
    },
    [unpinImmediately],
  );

  const handleTouchStart = React.useCallback((e: React.TouchEvent<HTMLDivElement>) => {
    touchStartYRef.current = e.touches[0]?.clientY ?? null;
  }, []);

  const handleTouchMove = React.useCallback(
    (e: React.TouchEvent<HTMLDivElement>) => {
      if (touchStartYRef.current === null) return;
      const curY = e.touches[0]?.clientY;
      if (curY !== undefined && curY - touchStartYRef.current > 6) {
        const el = scrollRef.current;
        if (el && el.scrollHeight > el.clientHeight) {
          unpinImmediately();
        }
      }
    },
    [unpinImmediately],
  );

  // Reset auto-stick pin whenever switching conversations
  React.useEffect(() => {
    pinnedRef.current = true;
    setIsPinned(true);
    programmaticScrollUntilRef.current = 0;
    const raf = window.requestAnimationFrame(() => {
      scrollToBottom(false);
    });
    return () => window.cancelAnimationFrame(raf);
  }, [threadKey, scrollToBottom]);

  // Stick to bottom on new messages or streaming resize while pinned
  React.useEffect(() => {
    if (pinnedRef.current) {
      scrollToBottom(false);
    }
  }, [messages.length, streaming, scrollToBottom]);

  React.useEffect(() => {
    const contentEl = contentRef.current;
    if (!contentEl || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => {
      if (pinnedRef.current) {
        const scroller = scrollRef.current;
        if (scroller) {
          scroller.scrollTop = scroller.scrollHeight;
          lastScrollTopRef.current = scroller.scrollTop;
        }
      }
    });
    ro.observe(contentEl);
    return () => ro.disconnect();
  }, []);

  const handleFeedbackToggle = (msg: ToneChatThreadMessage, target: "up" | "down") => {
    const current = msg.feedback !== undefined ? msg.feedback : (internalFeedback[msg.id] ?? null);
    const next: ToneChatFeedback = current === target ? null : target;
    if (msg.feedback === undefined) {
      setInternalFeedback((prev) => ({ ...prev, [msg.id]: next }));
    }
    triggerToneHaptic("selection");
    triggerToneSound("tick");
    msg.onFeedback?.(next);
    onFeedback?.(msg.id, next);
  };

  const resolvedStopLabel = stopLabel ?? (isZh ? "停止生成" : "Stop generating");

  return (
    <div
      data-slot="tone-chat-thread"
      data-tone-chat-thread="true"
      className={toneCn(
        "relative flex min-h-0 flex-col overflow-hidden rounded-[var(--tone-radius-xl)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)]",
        className,
      )}
    >
      <div className="sr-only" aria-live="polite" aria-atomic="true">
        {streaming ? (isZh ? "助手正在生成回复" : "Assistant is generating a response") : ""}
      </div>
      <div
        ref={scrollRef}
        onScroll={handleScroll}
        onWheel={handleWheel}
        onTouchStart={handleTouchStart}
        onTouchMove={handleTouchMove}
        role="log"
        aria-relevant="additions"
        className={toneCn(
          "tone-scrollbar min-h-0 flex-1 overflow-y-auto px-4 py-4",
          scrollClassName,
        )}
      >
        <div ref={contentRef} className="mx-auto flex w-full max-w-[740px] flex-col gap-5">
          {messages.length === 0 ? (
            (emptyState ?? (
              <div className="py-12 text-center">
                <p
                  style={{ fontSize: "var(--tone-text-caption)" }}
                  className="text-[var(--tone-ink-muted)]"
                >
                  {isZh ? "开始一段新对话" : "Start a new conversation"}
                </p>
              </div>
            ))
          ) : (
            <AnimatePresence initial={false}>
              {messages.map((msg, idx) => {
                const isUser = msg.role === "user";
                const isSystem = msg.role === "system";
                const isMsgStreaming =
                  Boolean(msg.streaming) ||
                  (streaming && msg.role === "assistant" && idx === messages.length - 1);
                const fb =
                  msg.feedback !== undefined ? msg.feedback : (internalFeedback[msg.id] ?? null);
                const canRegenerate = Boolean(msg.onRegenerate || onRegenerate);
                const isErrorMsg = msg.status === "error" || Boolean(msg.error);
                const allowFeedback = !isUser && (msg.showFeedback ?? !isErrorMsg);
                const showFooter =
                  !isSystem &&
                  !isMsgStreaming &&
                  (Boolean(msg.branch) ||
                    (isUser
                      ? Boolean(msg.copyText || msg.onEdit || msg.actions)
                      : Boolean(msg.copyText || allowFeedback || canRegenerate || msg.actions)));

                if (isSystem) {
                  return (
                    <div key={msg.id} className="flex justify-center">
                      <div
                        style={{ fontSize: "var(--tone-text-sm)" }}
                        className="rounded-[var(--tone-radius-sm)] border border-[var(--tone-border-subtle)] bg-[var(--tone-bg-subtle)] px-3 py-1 text-[var(--tone-ink-muted)]"
                      >
                        {msg.content}
                      </div>
                    </div>
                  );
                }

                return (
                  <motion.article
                    key={msg.id}
                    data-role={msg.role}
                    initial={
                      reduced
                        ? { opacity: 0 }
                        : isUser
                          ? { opacity: 0, y: 8, scale: 0.98 }
                          : { opacity: 0, y: 8 }
                    }
                    animate={{ opacity: 1, y: 0, scale: 1 }}
                    transition={resolveToneTransition(
                      { duration: TONE_DURATIONS.surface, ease: TONE_EASE_OUT },
                      motionMode,
                    )}
                    className={toneCn(
                      "flex flex-col gap-1.5",
                      isUser ? "items-end" : "items-start",
                    )}
                  >
                    {(msg.author || msg.timestamp) && (
                      <div
                        style={{ fontSize: "var(--tone-text-sm)" }}
                        className="flex items-center gap-2 px-1 text-[var(--tone-ink-muted)]"
                      >
                        {msg.author && (
                          <span className="font-medium text-[var(--tone-ink-secondary)]">
                            {msg.author}
                          </span>
                        )}
                        {msg.timestamp && <span className="tone-tabular">{msg.timestamp}</span>}
                      </div>
                    )}

                    {msg.meta && !isUser && <div className="w-full space-y-2">{msg.meta}</div>}

                    <div
                      className={toneCn(
                        isUser
                          ? "max-w-[85%] rounded-[var(--tone-radius-xl)] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] px-4 py-2.5 text-[var(--tone-ink)]"
                          : "w-full text-[var(--tone-ink)]",
                      )}
                      style={{ fontSize: "var(--tone-text-base)" }}
                    >
                      {msg.content}
                      {msg.status === "aborted" && !isMsgStreaming && (
                        <div className="mt-2">
                          <ToneBadge tone="neutral">
                            {isZh ? "已中止生成" : "Generation stopped"}
                          </ToneBadge>
                        </div>
                      )}
                      {(msg.status === "error" || msg.error) && !isMsgStreaming && (
                        <ToneAlert tone="destructive" locale={localeProp} className="mt-2">
                          {msg.error ??
                            (isZh ? "生成失败，请重试。" : "Generation failed. Please retry.")}
                        </ToneAlert>
                      )}
                      <AnimatePresence initial={false}>
                        {isMsgStreaming && (
                          <motion.div
                            key="streaming-strip"
                            initial={{ opacity: 0 }}
                            animate={{ opacity: 1 }}
                            exit={{ opacity: 0 }}
                            transition={resolveToneTransition(
                              { duration: TONE_DURATIONS.pageExit, ease: TONE_EASE_OUT },
                              motionMode,
                            )}
                            style={{ fontSize: "var(--tone-text-sm)" }}
                            className="mt-2 flex flex-wrap items-center gap-2 text-[var(--tone-accent-ink)]"
                          >
                            <span className="inline-flex items-center gap-1.5">
                              <ToneSpinner
                                size="sm"
                                role="presentation"
                                aria-hidden="true"
                                className="h-3 w-3 shrink-0"
                              />
                              <span className="tone-shimmer-text font-medium">
                                {isZh ? "正在生成…" : "Generating…"}
                              </span>
                            </span>
                            {onStop && (
                              <button
                                type="button"
                                onClick={() => {
                                  triggerToneHaptic("impact-light");
                                  triggerToneSound("tick");
                                  onStop();
                                }}
                                style={{ fontSize: "var(--tone-text-sm)" }}
                                className="tone-focus tone-pressable inline-flex h-7 cursor-pointer items-center gap-1 rounded-[var(--tone-radius-sm)] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] px-2.5 font-medium text-[var(--tone-ink-secondary)] hover:border-[var(--tone-border-hover)] hover:text-[var(--tone-ink)]"
                              >
                                <Square size={9} fill="currentColor" strokeWidth={0} />
                                <span>{resolvedStopLabel}</span>
                              </button>
                            )}
                          </motion.div>
                        )}
                      </AnimatePresence>
                    </div>

                    <AnimatePresence initial={false}>
                      {showFooter && (
                        <motion.div
                          key="thread-footer"
                          initial={reduced ? { opacity: 0 } : { opacity: 0, y: 3 }}
                          animate={{ opacity: 1, y: 0 }}
                          exit={{ opacity: 0 }}
                          transition={resolveToneTransition(
                            { duration: TONE_DURATIONS.control, ease: TONE_EASE_OUT },
                            motionMode,
                          )}
                          className="mt-0.5 flex flex-wrap items-center gap-1.5"
                        >
                          {/* Message Version Branch Switcher */}
                          {msg.branch && msg.branch.total > 1 && (
                            <div
                              role="group"
                              aria-label={isZh ? "消息分支版本" : "Message branch versions"}
                              className="inline-flex items-center gap-0.5"
                            >
                              <button
                                type="button"
                                disabled={msg.branch.current <= 1}
                                aria-label={isZh ? "上一版本" : "Previous branch"}
                                onClick={() => {
                                  if (!msg.branch || msg.branch.current <= 1) return;
                                  triggerToneHaptic("selection");
                                  triggerToneSound("tick");
                                  msg.branch.onPrev?.();
                                  msg.branch.onChange?.(msg.branch.current - 1);
                                }}
                                className="tone-focus tone-touch-target inline-flex h-6 w-6 cursor-pointer items-center justify-center rounded-full text-[var(--tone-ink-secondary)] transition-colors duration-[var(--tone-dur-micro)] hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-ink)] disabled:cursor-not-allowed disabled:opacity-35"
                              >
                                <ChevronLeft
                                  size={12}
                                  strokeWidth={TONE_ICON_STROKE}
                                  absoluteStrokeWidth
                                />
                              </button>
                              <span
                                style={{
                                  fontFamily: "var(--tone-font-mono)",
                                  fontSize: "var(--tone-text-sm)",
                                }}
                                className="tone-tabular px-1 font-medium text-[var(--tone-ink-secondary)]"
                              >
                                {msg.branch.current} / {msg.branch.total}
                              </span>
                              <button
                                type="button"
                                disabled={msg.branch.current >= msg.branch.total}
                                aria-label={isZh ? "下一版本" : "Next branch"}
                                onClick={() => {
                                  if (!msg.branch || msg.branch.current >= msg.branch.total) return;
                                  triggerToneHaptic("selection");
                                  triggerToneSound("tick");
                                  msg.branch.onNext?.();
                                  msg.branch.onChange?.(msg.branch.current + 1);
                                }}
                                className="tone-focus tone-touch-target inline-flex h-6 w-6 cursor-pointer items-center justify-center rounded-full text-[var(--tone-ink-secondary)] transition-colors duration-[var(--tone-dur-micro)] hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-ink)] disabled:cursor-not-allowed disabled:opacity-35"
                              >
                                <ChevronRight
                                  size={12}
                                  strokeWidth={TONE_ICON_STROKE}
                                  absoluteStrokeWidth
                                />
                              </button>
                            </div>
                          )}

                          {isUser && !isMsgStreaming && (
                            <>
                              {msg.copyText && (
                                <ToneCopyButton
                                  value={msg.copyText}
                                  label={isZh ? "复制" : "Copy"}
                                  copiedLabel={isZh ? "已复制" : "Copied"}
                                  variant="ghost"
                                  size="sm"
                                />
                              )}
                              {msg.onEdit && (
                                <button
                                  type="button"
                                  onClick={() => {
                                    triggerToneHaptic("selection");
                                    triggerToneSound("tick");
                                    msg.onEdit?.();
                                  }}
                                  style={{ fontSize: "var(--tone-text-sm)" }}
                                  className="tone-focus inline-flex h-7 cursor-pointer items-center gap-1 rounded-[var(--tone-radius-md)] px-2 text-[var(--tone-ink-muted)] transition-colors duration-[var(--tone-dur-micro)] hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-ink)]"
                                >
                                  <Pencil
                                    size={12}
                                    strokeWidth={TONE_ICON_STROKE}
                                    absoluteStrokeWidth
                                  />
                                  <span>
                                    {msg.editLabel ?? (isZh ? "编辑重发" : "Edit & resend")}
                                  </span>
                                </button>
                              )}
                              {msg.actions}
                            </>
                          )}

                          {!isUser && !isMsgStreaming && (
                            <>
                              {msg.copyText && (
                                <ToneCopyButton
                                  value={msg.copyText}
                                  label={isZh ? "复制" : "Copy"}
                                  copiedLabel={isZh ? "已复制" : "Copied"}
                                  variant="ghost"
                                  size="sm"
                                />
                              )}

                              {allowFeedback && (
                                <>
                                  <button
                                    type="button"
                                    aria-pressed={fb === "up"}
                                    aria-label={isZh ? "有帮助" : "Helpful"}
                                    onClick={() => handleFeedbackToggle(msg, "up")}
                                    className={toneCn(
                                      "tone-focus inline-flex h-7 w-7 cursor-pointer items-center justify-center rounded-[var(--tone-radius-md)] transition-colors duration-[var(--tone-dur-micro)]",
                                      fb === "up"
                                        ? "bg-[var(--tone-success-soft)] text-[var(--tone-success-ink)]"
                                        : "text-[var(--tone-ink-muted)] hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-ink)]",
                                    )}
                                  >
                                    <ThumbsUp
                                      size={13}
                                      strokeWidth={TONE_ICON_STROKE}
                                      absoluteStrokeWidth
                                    />
                                  </button>

                                  <button
                                    type="button"
                                    aria-pressed={fb === "down"}
                                    aria-label={isZh ? "无帮助" : "Not helpful"}
                                    onClick={() => handleFeedbackToggle(msg, "down")}
                                    className={toneCn(
                                      "tone-focus inline-flex h-7 w-7 cursor-pointer items-center justify-center rounded-[var(--tone-radius-md)] transition-colors duration-[var(--tone-dur-micro)]",
                                      fb === "down"
                                        ? "bg-[var(--tone-danger-soft)] text-[var(--tone-danger-ink)]"
                                        : "text-[var(--tone-ink-muted)] hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-ink)]",
                                    )}
                                  >
                                    <ThumbsDown
                                      size={13}
                                      strokeWidth={TONE_ICON_STROKE}
                                      absoluteStrokeWidth
                                    />
                                  </button>
                                </>
                              )}

                              {canRegenerate && (
                                <button
                                  type="button"
                                  onClick={() => {
                                    triggerToneHaptic("selection");
                                    triggerToneSound("tick");
                                    msg.onRegenerate?.();
                                    onRegenerate?.(msg.id);
                                  }}
                                  style={{ fontSize: "var(--tone-text-sm)" }}
                                  className="tone-focus inline-flex h-7 cursor-pointer items-center gap-1 rounded-[var(--tone-radius-md)] px-2 text-[var(--tone-ink-muted)] transition-colors duration-[var(--tone-dur-micro)] hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-ink)]"
                                >
                                  <RotateCcw
                                    size={12}
                                    strokeWidth={TONE_ICON_STROKE}
                                    absoluteStrokeWidth
                                  />
                                  <span>{isZh ? "重新生成" : "Regenerate"}</span>
                                </button>
                              )}

                              {msg.actions}
                            </>
                          )}
                        </motion.div>
                      )}
                    </AnimatePresence>
                  </motion.article>
                );
              })}
            </AnimatePresence>
          )}
        </div>
      </div>

      {/* Overlay Glass Floating "Jump to Latest" Pill */}
      <AnimatePresence>
        {!isPinned && (
          <motion.div
            key="jump-to-latest"
            initial={reduced ? { opacity: 0 } : { opacity: 0, y: 10, scale: 0.94 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={
              reduced
                ? {
                    opacity: 0,
                    transition: resolveToneTransition(TONE_REDUCED_TRANSITION, motionMode),
                  }
                : {
                    opacity: 0,
                    y: 8,
                    scale: 0.94,
                    transition: { duration: TONE_DURATIONS.pageExit, ease: TONE_EASE_OUT },
                  }
            }
            transition={resolveToneTransition(
              {
                ...TONE_SPRING_SNAPPY,
                opacity: { duration: TONE_DURATIONS.control, ease: TONE_EASE_OUT },
              },
              motionMode,
            )}
            className="pointer-events-none absolute inset-x-0 bottom-3.5 z-10 flex justify-center px-4"
          >
            <ToneGlass
              tier="floating"
              rounded="pill"
              interactive={!reduced}
              className="pointer-events-auto"
            >
              <button
                type="button"
                onClick={() => {
                  triggerToneHaptic("selection");
                  triggerToneSound("pop");
                  scrollToBottom(true);
                }}
                style={{ fontSize: "var(--tone-text-sm)" }}
                className="tone-focus inline-flex cursor-pointer items-center gap-1.5 rounded-[var(--tone-radius-pill)] px-3.5 py-1.5 font-medium text-[var(--tone-ink)]"
              >
                {streaming && (
                  <ToneSpinner
                    size="sm"
                    role="presentation"
                    aria-hidden="true"
                    className="h-3 w-3 shrink-0"
                  />
                )}
                <span>{isZh ? "回到底部" : "Jump to latest"}</span>
                <ArrowDown size={13} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
              </button>
            </ToneGlass>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}
