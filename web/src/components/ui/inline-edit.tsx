"use client";
/* @tone-ui-primitive */

import { Check, Pencil, X } from "lucide-react";
import { AnimatePresence, m as motion } from "motion/react";
import * as React from "react";
import { toneCn } from "@/lib/tone-cn";
import { classifyHumanError } from "@/lib/human-error";
import { isToneZhLocale, type ToneLocale, triggerToneSound } from "@/lib/tone-format";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import {
  resolveToneTransition,
  TONE_ENTER_TRANSITION,
  TONE_EXIT_TRANSITION,
} from "@/lib/tone-motion";
import { TonePortal, useFloatingPosition } from "@/lib/tone-portal";
import {
  isImeComposing,
  ToneGlassSurfaceProvider,
  triggerToneHaptic,
  useToneLocale,
  useToneMotionMode,
} from "@/lib/tone-runtime";
import { ToneSpinner } from "@/components/ui/spinner";

export type ToneInlineEditSize = "sm" | "md" | "lg" | "display";

export interface ToneInlineEditProps {
  /** Controlled text value. */
  value?: string;
  /** Uncontrolled initial text value. */
  defaultValue?: string;
  /** Invoked on every draft change while editing. */
  onChange?: (value: string) => void;
  /** Invoked when the user commits an edit (supports async save with spinner lock). */
  onSave?: (value: string) => void | Promise<void>;
  /** Invoked when the user cancels editing via Escape or Cancel button. */
  onCancel?: () => void;
  /** Invoked whenever editing mode toggles. */
  onEditingChange?: (editing: boolean) => void;
  /** Optional validator returning an inline error message to block commit. */
  validate?: (value: string) => string | null | undefined;
  /** Enable multi-line textarea editing (default `false`). */
  multiline?: boolean;
  /** Optional initial minimum rows when `multiline` is `true` (default auto-grows from content with zero height jump). */
  rows?: number;
  /** In multiline mode, commit on plain Enter instead of Cmd/Ctrl+Enter (default `false`). */
  submitOnEnter?: boolean;
  /** Commit edits when focus leaves the input (default `true`). */
  submitOnBlur?: boolean;
  /** Show inline confirm & cancel icon buttons while editing (default `true`). */
  showControls?: boolean;
  /** Show subtle 1.5px pencil affordance on hover/focus (default `true`). */
  showEditIcon?: boolean;
  /** Trim leading/trailing whitespace on commit (default `true`). */
  trim?: boolean;
  /** Allow committing an empty string (default `true`). */
  allowEmpty?: boolean;
  /** Select all input text when entering edit mode (default `false`). */
  selectAllOnFocus?: boolean;
  size?: ToneInlineEditSize;
  placeholder?: string;
  emptyText?: string;
  maxLength?: number;
  disabled?: boolean;
  readOnly?: boolean;
  id?: string;
  name?: string;
  "aria-label"?: string;
  "aria-describedby"?: string;
  locale?: ToneLocale;
  className?: string;
  displayClassName?: string;
  inputClassName?: string;
}

const INLINE_EDIT_SIZE_CLASS: Record<ToneInlineEditSize, string> = {
  sm: "text-[length:var(--tone-text-sm)] leading-[var(--tone-leading-snug)] px-1.5 py-0.5",
  md: "text-[length:var(--tone-text-caption)] leading-[var(--tone-leading-normal)] px-2 py-1",
  lg: "text-[length:var(--tone-text-lg)] leading-[var(--tone-leading-snug)] font-semibold tracking-[var(--tone-tracking-heading)] px-2 py-1",
  display:
    "text-[length:var(--tone-text-2xl)] leading-[var(--tone-leading-tight)] font-semibold tracking-[var(--tone-tracking-display)] px-2.5 py-1",
};

/** Input editing scale uses 16px floor on mobile (<640px) to prevent iOS Safari focus auto-zoom */
const INLINE_EDIT_INPUT_SIZE_CLASS: Record<ToneInlineEditSize, string> = {
  sm: "text-[16px] sm:text-[length:var(--tone-text-sm)] leading-[var(--tone-leading-snug)] px-1.5 py-0.5",
  md: "text-[16px] sm:text-[length:var(--tone-text-caption)] leading-[var(--tone-leading-normal)] px-2 py-1",
  lg: "text-[length:var(--tone-text-lg)] leading-[var(--tone-leading-snug)] font-semibold tracking-[var(--tone-tracking-heading)] px-2 py-1",
  display:
    "text-[length:var(--tone-text-2xl)] leading-[var(--tone-leading-tight)] font-semibold tracking-[var(--tone-tracking-display)] px-2.5 py-1",
};

const INLINE_EDIT_ICON_SIZE: Record<ToneInlineEditSize, number> = {
  sm: 12,
  md: 13,
  lg: 15,
  display: 16,
};

/**
 * Click-to-edit inline text primitive:
 * - Rest state is pure paper with hover tint + 1.5px pencil cue and zero baseline jitter
 * - Active state matches exact typography & padding metrics, with full CJK IME composition guards
 * - Supports single-line and multi-line editing, sync/async save, validation, and optional confirm/cancel buttons
 */
const INLINE_ERROR_COPY: Readonly<Record<string, readonly [zh: string, en: string]>> = {
  "humanError.unauthorized": [
    "登录状态已失效，请重新登录后再试",
    "Session expired. Please sign in again.",
  ],
  "humanError.forbidden": [
    "当前账号无权执行此修改",
    "You do not have permission to make this change.",
  ],
  "humanError.notFound": ["目标内容不存在或已被移除", "This item no longer exists."],
  "humanError.conflict": [
    "内容与现有记录冲突，请刷新后重试",
    "Conflict detected. Please refresh and try again.",
  ],
  "humanError.code.versionConflict": [
    "内容已被他人更新，请刷新后重试",
    "Updated by someone else. Please refresh and try again.",
  ],
  "humanError.rateLimited": [
    "操作过于频繁，请稍后重试",
    "Too many requests. Please try again shortly.",
  ],
  "humanError.offline": [
    "网络连接已断开，请检查网络后重试",
    "You appear to be offline. Check your connection and retry.",
  ],
  "humanError.timeout": ["请求超时，请稍后重试", "Request timed out. Please try again."],
  "humanError.serverBusy": [
    "服务暂时繁忙，请稍后重试",
    "Service is temporarily busy. Please try again shortly.",
  ],
  "humanError.validation.generic": [
    "输入格式不符合要求，请检查后重试",
    "Input format is invalid. Please review and try again.",
  ],
};

function humanizeInlineEditError(err: unknown, isZh: boolean): string {
  const classified = classifyHumanError(err);
  const entry = INLINE_ERROR_COPY[classified.summaryKey];
  if (entry) return isZh ? entry[0] : entry[1];
  return isZh ? "保存失败，请重试" : "Failed to save";
}

export const ToneInlineEdit = React.forwardRef<HTMLDivElement, ToneInlineEditProps>(
  function ToneInlineEdit(
    {
      value: controlledValue,
      defaultValue = "",
      onChange,
      onSave,
      onCancel,
      onEditingChange,
      validate,
      multiline = false,
      rows,
      submitOnEnter = false,
      submitOnBlur = true,
      showControls = true,
      showEditIcon = true,
      trim = true,
      allowEmpty = true,
      selectAllOnFocus = false,
      size = "md",
      placeholder,
      emptyText,
      maxLength,
      disabled = false,
      readOnly = false,
      id,
      name,
      "aria-label": ariaLabelProp,
      "aria-describedby": ariaDescribedbyProp,
      locale: localeProp,
      className = "",
      displayClassName = "",
      inputClassName = "",
    },
    ref,
  ) {
    const locale = useToneLocale(localeProp);
    const isZh = isToneZhLocale(locale);
    const motionMode = useToneMotionMode();
    const reduced = motionMode !== "normal";
    const barEnterTx = resolveToneTransition(TONE_ENTER_TRANSITION, motionMode);
    const barExitTx = resolveToneTransition(TONE_EXIT_TRANSITION, motionMode);
    const autoId = React.useId();
    const controlId = id ?? `tone-inline-edit-${autoId}`;
    const errorId = `${controlId}-err`;

    const isControlled = controlledValue !== undefined;
    const [uncontrolledValue, setUncontrolledValue] = React.useState(defaultValue);
    const committedValue = isControlled ? controlledValue : uncontrolledValue;

    const [editing, setEditing] = React.useState(false);
    const [draft, setDraft] = React.useState(committedValue);
    const [saving, setSaving] = React.useState(false);
    const [errorMessage, setErrorMessage] = React.useState<string | null>(null);
    const [savedFlash, setSavedFlash] = React.useState(false);
    const savedFlashTimerRef = React.useRef<number | null>(null);

    React.useEffect(() => {
      return () => {
        if (savedFlashTimerRef.current !== null) window.clearTimeout(savedFlashTimerRef.current);
      };
    }, []);

    const anchorRef = React.useRef<HTMLDivElement | null>(null);
    const controlsRef = React.useRef<HTMLDivElement | null>(null);
    const triggerRef = React.useRef<HTMLButtonElement | null>(null);
    const inputRef = React.useRef<HTMLInputElement | null>(null);
    const textareaRef = React.useRef<HTMLTextAreaElement | null>(null);
    const skipBlurCommitRef = React.useRef(false);
    const showFloatingBar = editing && (showControls || Boolean(errorMessage));
    const { floatingRef: controlsFloatingRef, style: controlsFloatingStyle } = useFloatingPosition(
      anchorRef,
      showFloatingBar,
      {
        placement: "bottom",
        align: multiline ? "start" : "end",
        offset: 6,
        matchWidth: multiline,
      },
    );

    React.useEffect(() => {
      if (!editing) {
        setDraft(committedValue);
      }
    }, [committedValue, editing]);

    const setEditingState = React.useCallback(
      (next: boolean) => {
        setEditing(next);
        onEditingChange?.(next);
      },
      [onEditingChange],
    );

    const startEditing = React.useCallback(() => {
      if (disabled || readOnly || saving) return;
      setDraft(committedValue);
      setErrorMessage(null);
      setEditingState(true);
      if (typeof window !== "undefined") {
        window.requestAnimationFrame(() => {
          const el = multiline ? textareaRef.current : inputRef.current;
          if (!el) return;
          el.focus();
          if (selectAllOnFocus) {
            el.select();
          } else {
            const len = el.value.length;
            el.setSelectionRange(len, len);
          }
        });
      }
    }, [disabled, readOnly, saving, committedValue, setEditingState, multiline, selectAllOnFocus]);

    const cancelEditing = React.useCallback(() => {
      if (saving) return;
      skipBlurCommitRef.current = true;
      setDraft(committedValue);
      setErrorMessage(null);
      setEditingState(false);
      onCancel?.();
      if (typeof window !== "undefined") {
        window.requestAnimationFrame(() => {
          skipBlurCommitRef.current = false;
          triggerRef.current?.focus();
        });
      }
    }, [saving, committedValue, setEditingState, onCancel]);

    const commitEditing = React.useCallback(
      async (restoreFocus = true) => {
        if (saving) return;
        const candidate = trim ? draft.trim() : draft;

        if (!allowEmpty && candidate.length === 0) {
          setErrorMessage(isZh ? "内容不能为空" : "Value cannot be empty");
          return;
        }
        if (validate) {
          const validationErr = validate(candidate);
          if (validationErr) {
            setErrorMessage(validationErr);
            return;
          }
        }

        const focusTriggerLater = () => {
          if (restoreFocus && typeof window !== "undefined") {
            window.requestAnimationFrame(() => {
              triggerRef.current?.focus();
            });
          }
        };

        setErrorMessage(null);
        if (candidate === committedValue) {
          setEditingState(false);
          focusTriggerLater();
          return;
        }

        try {
          const result = onSave?.(candidate);
          if (result && typeof (result as Promise<void>).then === "function") {
            setSaving(true);
            await result;
          }
          if (!isControlled) setUncontrolledValue(candidate);
          triggerToneHaptic("selection");
          triggerToneSound("confirm");
          setEditingState(false);
          if (motionMode !== "instant") {
            setSavedFlash(true);
            if (savedFlashTimerRef.current !== null) {
              window.clearTimeout(savedFlashTimerRef.current);
            }
            savedFlashTimerRef.current = window.setTimeout(() => setSavedFlash(false), 300);
          }
          focusTriggerLater();
        } catch (err) {
          setErrorMessage(humanizeInlineEditError(err, isZh));
        } finally {
          setSaving(false);
        }
      },
      [
        saving,
        trim,
        draft,
        allowEmpty,
        isZh,
        validate,
        committedValue,
        onSave,
        isControlled,
        setEditingState,
        motionMode,
      ],
    );

    const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement | HTMLTextAreaElement>) => {
      if (isImeComposing(e)) {
        if (e.key === "Enter") e.preventDefault();
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        cancelEditing();
        return;
      }
      if (e.key === "Enter") {
        if (!multiline) {
          e.preventDefault();
          void commitEditing();
        } else if (submitOnEnter ? !e.shiftKey : e.metaKey || e.ctrlKey) {
          e.preventDefault();
          void commitEditing();
        }
      }
    };

    const resolvedEmpty =
      emptyText ?? placeholder ?? (isZh ? "点击输入内容..." : "Click to edit...");
    const hasValue = committedValue.length > 0;
    const describedBy =
      [ariaDescribedbyProp, errorMessage ? errorId : undefined].filter(Boolean).join(" ") ||
      undefined;
    const iconPx = INLINE_EDIT_ICON_SIZE[size];
    const multilineMirrorText = draft
      ? draft.endsWith("\n")
        ? `${draft}\u200b`
        : draft
      : placeholder || "\u200b";
    const singlelineMirrorText = draft || placeholder || "\u200b";
    const resolvedRows = rows && rows > 0 ? Math.floor(rows) : 1;
    const multilineMinHeightStyle: React.CSSProperties | undefined =
      resolvedRows > 1 ? { minHeight: `calc(${resolvedRows} * 1.5em + 0.5rem)` } : undefined;

    return (
      <div
        ref={ref}
        style={{ fontFamily: "var(--tone-font-sans)" }}
        className={toneCn(
          "relative min-w-0",
          multiline ? "flex w-full flex-col" : "inline-flex max-w-full flex-col align-top",
          className,
        )}
      >
        <div
          ref={anchorRef}
          className={toneCn("min-w-0", multiline ? "w-full" : "inline-grid max-w-full")}
        >
          {name && <input type="hidden" name={name} value={committedValue} disabled={disabled} />}

          {editing ? (
            <div
              className={toneCn(
                "relative min-w-0",
                multiline ? "w-full" : "inline-grid max-w-full",
              )}
            >
              {multiline ? (
                <div className="grid w-full min-w-0">
                  <div
                    aria-hidden="true"
                    style={multilineMinHeightStyle}
                    className={toneCn(
                      "pointer-events-none invisible col-start-1 row-start-1 whitespace-pre-wrap break-words rounded-[var(--tone-radius-md)] border border-transparent",
                      INLINE_EDIT_INPUT_SIZE_CLASS[size],
                      inputClassName,
                    )}
                  >
                    {multilineMirrorText}
                  </div>
                  <textarea
                    ref={textareaRef}
                    id={controlId}
                    rows={resolvedRows}
                    style={multilineMinHeightStyle}
                    value={draft}
                    maxLength={maxLength}
                    disabled={saving}
                    placeholder={placeholder}
                    aria-label={ariaLabelProp ?? (isZh ? "编辑内容" : "Edit text")}
                    aria-invalid={errorMessage ? true : undefined}
                    aria-describedby={describedBy}
                    onChange={(e) => {
                      const next = e.target.value;
                      setDraft(next);
                      if (errorMessage) setErrorMessage(null);
                      onChange?.(next);
                    }}
                    onKeyDown={handleKeyDown}
                    onBlur={(e) => {
                      const next = e.relatedTarget as Node | null;
                      if (next && controlsRef.current?.contains(next)) return;
                      if (submitOnBlur && !skipBlurCommitRef.current) {
                        void commitEditing(false);
                      }
                    }}
                    className={toneCn(
                      "tone-input-focus col-start-1 row-start-1 h-full w-full min-w-0 resize-none overflow-hidden rounded-[var(--tone-radius-md)] border bg-[var(--tone-bg-input)] text-[var(--tone-ink)] outline-none transition-[border-color,box-shadow] duration-[var(--tone-dur-micro)] placeholder:text-[var(--tone-ink-faint)]",
                      errorMessage
                        ? "border-[var(--tone-danger)] shadow-[var(--tone-shadow-danger-focus)]"
                        : "border-[var(--tone-control-accent)] shadow-[var(--tone-shadow-input-focus)]",
                      INLINE_EDIT_INPUT_SIZE_CLASS[size],
                      inputClassName,
                    )}
                  />
                </div>
              ) : (
                <>
                  <span
                    aria-hidden="true"
                    className={toneCn(
                      "pointer-events-none invisible col-start-1 row-start-1 min-w-[4ch] whitespace-pre rounded-[var(--tone-radius-md)] border border-transparent",
                      INLINE_EDIT_INPUT_SIZE_CLASS[size],
                      inputClassName,
                    )}
                  >
                    {singlelineMirrorText}
                  </span>
                  <input
                    ref={inputRef}
                    id={controlId}
                    type="text"
                    size={1}
                    value={draft}
                    maxLength={maxLength}
                    disabled={saving}
                    placeholder={placeholder}
                    aria-label={ariaLabelProp ?? (isZh ? "编辑内容" : "Edit text")}
                    aria-invalid={errorMessage ? true : undefined}
                    aria-describedby={describedBy}
                    onChange={(e) => {
                      const next = e.target.value;
                      setDraft(next);
                      if (errorMessage) setErrorMessage(null);
                      onChange?.(next);
                    }}
                    onKeyDown={handleKeyDown}
                    onBlur={(e) => {
                      const next = e.relatedTarget as Node | null;
                      if (next && controlsRef.current?.contains(next)) return;
                      if (submitOnBlur && !skipBlurCommitRef.current) {
                        void commitEditing(false);
                      }
                    }}
                    className={toneCn(
                      "tone-input-focus col-start-1 row-start-1 w-full min-w-[4ch] rounded-[var(--tone-radius-md)] border bg-[var(--tone-bg-input)] text-[var(--tone-ink)] outline-none transition-[border-color,box-shadow] duration-[var(--tone-dur-micro)] placeholder:text-[var(--tone-ink-faint)]",
                      errorMessage
                        ? "border-[var(--tone-danger)] shadow-[var(--tone-shadow-danger-focus)]"
                        : "border-[var(--tone-control-accent)] shadow-[var(--tone-shadow-input-focus)]",
                      INLINE_EDIT_INPUT_SIZE_CLASS[size],
                      inputClassName,
                    )}
                  />
                </>
              )}
            </div>
          ) : (
            <button
              ref={triggerRef}
              id={controlId}
              type="button"
              disabled={disabled}
              aria-label={
                ariaLabelProp
                  ? `${ariaLabelProp}: ${hasValue ? committedValue : resolvedEmpty}`
                  : isZh
                    ? `点击编辑：${hasValue ? committedValue : resolvedEmpty}`
                    : `Click to edit: ${hasValue ? committedValue : resolvedEmpty}`
              }
              aria-describedby={describedBy}
              onClick={startEditing}
              className={toneCn(
                "tone-focus group relative inline-flex max-w-full items-center gap-1.5 rounded-[var(--tone-radius-md)] border border-transparent text-start transition-colors duration-[var(--tone-dur-surface)] ease-[var(--tone-ease-out)]",
                savedFlash ? "bg-[var(--tone-success-soft)]" : "bg-transparent",
                multiline && "block w-full whitespace-pre-wrap",
                disabled
                  ? "cursor-not-allowed opacity-[var(--tone-opacity-disabled,0.45)]"
                  : readOnly
                    ? "cursor-default"
                    : "cursor-text hover:bg-[var(--tone-bg-hover)]",
                INLINE_EDIT_SIZE_CLASS[size],
                multiline && showEditIcon && !disabled && !readOnly && "pe-7",
                displayClassName,
              )}
            >
              <span
                className={toneCn(
                  "min-w-0 break-words",
                  multiline ? "block w-full" : "flex-1",
                  hasValue ? "text-[var(--tone-ink)]" : "text-[var(--tone-ink-faint)]",
                )}
              >
                {hasValue ? committedValue : resolvedEmpty}
              </span>
              {showEditIcon && !disabled && !readOnly && (
                <Pencil
                  size={iconPx}
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                  aria-hidden="true"
                  className={toneCn(
                    "pointer-events-none shrink-0 text-[var(--tone-ink-faint)] opacity-0 transition-opacity duration-[var(--tone-dur-micro)] ease-[var(--tone-ease-out)] group-hover:opacity-100 group-focus-visible:opacity-100 [@media(hover:none),(pointer:coarse)]:opacity-100",
                    multiline && "absolute top-1.5 end-1.5",
                  )}
                />
              )}
            </button>
          )}
        </div>
        <TonePortal anchorRef={anchorRef}>
          <AnimatePresence>
            {showFloatingBar && (
              <div
                ref={(node) => {
                  controlsFloatingRef(node);
                  controlsRef.current = node;
                }}
                style={{ ...controlsFloatingStyle, zIndex: 60 }}
                className="pointer-events-none"
              >
                <motion.div
                  key="tone-inline-edit-controls"
                  initial={reduced ? { opacity: 0 } : { opacity: 0, y: -4, scale: 0.97 }}
                  animate={{ opacity: 1, y: 0, scale: 1 }}
                  exit={
                    reduced
                      ? { opacity: 0, transition: barExitTx }
                      : { opacity: 0, y: -3, scale: 0.98, transition: barExitTx }
                  }
                  transition={barEnterTx}
                  className={toneCn(
                    "pointer-events-none flex items-center gap-2",
                    multiline ? "w-full justify-between" : "justify-end",
                  )}
                >
                  {errorMessage ? (
                    <p
                      id={errorId}
                      role="alert"
                      className="pointer-events-auto max-w-[min(280px,calc(100vw-24px))] rounded-[var(--tone-radius-sm)] border border-[var(--tone-danger)]/25 bg-[var(--tone-bg-surface)] px-2 py-0.5 text-[length:var(--tone-text-sm)] font-medium break-words text-[var(--tone-danger-ink)] shadow-[var(--tone-shadow-sm)]"
                    >
                      {errorMessage}
                    </p>
                  ) : (
                    <span />
                  )}

                  {showControls && (
                    <div
                      data-tone-glass-host=""
                      data-tone-glass-surface="true"
                      style={
                        {
                          "--tone-parent-radius": "var(--tone-radius-md)",
                          "--tone-parent-pad": "4px",
                        } as React.CSSProperties
                      }
                      className="tone-glass-floating pointer-events-auto inline-flex shrink-0 items-center gap-1 rounded-[var(--tone-radius-md)] border p-1 [@media(hover:none),(pointer:coarse)]:gap-1.5"
                    >
                      <ToneGlassSurfaceProvider tier="floating">
                        {multiline && (
                          <span className="px-1.5 text-[length:var(--tone-text-sm)] whitespace-nowrap text-[var(--tone-ink-muted)]">
                            {submitOnEnter
                              ? isZh
                                ? "↵ 保存 · ⇧↵ 换行"
                                : "↵ save · ⇧↵ newline"
                              : isZh
                                ? "⌘/Ctrl+↵ 保存 · Esc 取消"
                                : "⌘/Ctrl+↵ save · Esc cancel"}
                          </span>
                        )}
                        <button
                          type="button"
                          disabled={saving}
                          aria-label={isZh ? "取消" : "Cancel"}
                          onMouseDown={(e) => e.preventDefault()}
                          onClick={cancelEditing}
                          className="tone-pressable tone-press-icon tone-focus inline-flex h-6 w-6 cursor-pointer items-center justify-center rounded-[var(--tone-radius-concentric)] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] text-[var(--tone-ink-secondary)] hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-ink)] disabled:cursor-not-allowed disabled:opacity-[var(--tone-opacity-disabled,0.45)] [@media(hover:none),(pointer:coarse)]:h-11 [@media(hover:none),(pointer:coarse)]:w-11"
                        >
                          <X size={12} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                        </button>
                        <button
                          type="button"
                          disabled={saving}
                          aria-label={isZh ? "保存" : "Save"}
                          onMouseDown={(e) => e.preventDefault()}
                          onClick={() => void commitEditing()}
                          className="tone-pressable tone-press-icon tone-bevel-cta tone-focus inline-flex h-6 w-6 cursor-pointer items-center justify-center rounded-[var(--tone-radius-concentric)] border border-transparent bg-[var(--tone-primary)] text-[var(--tone-ink-on-primary)] shadow-[var(--tone-bevel-primary)] hover:bg-[var(--tone-primary-hover)] active:bg-[var(--tone-primary-active)] active:shadow-[var(--tone-bevel-pressed)] disabled:cursor-not-allowed disabled:opacity-[var(--tone-opacity-disabled,0.45)] [@media(hover:none),(pointer:coarse)]:h-11 [@media(hover:none),(pointer:coarse)]:w-11"
                        >
                          {saving ? (
                            <ToneSpinner
                              size="xs"
                              role="presentation"
                              aria-hidden="true"
                              className="text-current"
                            />
                          ) : (
                            <Check size={12} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                          )}
                        </button>
                      </ToneGlassSurfaceProvider>
                    </div>
                  )}
                </motion.div>
              </div>
            )}
          </AnimatePresence>
        </TonePortal>
      </div>
    );
  },
);

ToneInlineEdit.displayName = "ToneInlineEdit";

export const InlineEdit = ToneInlineEdit;
export type InlineEditSize = ToneInlineEditSize;
export type InlineEditProps = ToneInlineEditProps;
