"use client";
/* @tone-ui-primitive */

import { AlertCircle, X } from "lucide-react";
import { AnimatePresence, m as motion } from "motion/react";
import * as React from "react";
import { toneCn } from "@/lib/tone-cn";
import { isToneZhLocale, type ToneLocale } from "@/lib/tone-format";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { resolveToneTransition, TONE_EXIT_TRANSITION, TONE_SPRING_SNAPPY } from "@/lib/tone-motion";
import { isImeComposing, useToneLocale, useToneMotionMode } from "@/lib/tone-runtime";
import { useToneFieldContext, useToneFormError } from "@/components/ui/field";
import { ToneCollapse } from "@/components/ui/presence";

/* ==========================================================================
 * 5.5 Rich Product & Motion Components (10 New High-Craft Exports)
 * ========================================================================== */

/**
 * 1. ToneTagInput — Origin UI / Linear style tag chip input with popLayout spring reflow.
 */
export interface ToneTagInputProps {
  value?: ReadonlyArray<string>;
  defaultValue?: ReadonlyArray<string>;
  onChange?: (next: string[]) => void;
  placeholder?: string;
  size?: "sm" | "md" | "lg";
  maxTags?: number;
  stripHash?: boolean;
  disabled?: boolean;
  required?: boolean;
  error?: string | boolean | null;
  id?: string;
  name?: string;
  "aria-label"?: string;
  "aria-labelledby"?: string;
  "aria-invalid"?: React.AriaAttributes["aria-invalid"];
  "aria-describedby"?: string;
  locale?: ToneLocale;
  className?: string;
}

export const ToneTagInput = React.forwardRef<HTMLInputElement, ToneTagInputProps>(
  function ToneTagInput(
    {
      value: controlledValue,
      defaultValue = [],
      onChange,
      placeholder,
      size = "md",
      maxTags = 12,
      stripHash = false,
      disabled: disabledProp,
      required: requiredProp,
      error,
      id: idProp,
      name,
      "aria-label": ariaLabelProp,
      "aria-labelledby": ariaLabelledbyProp,
      "aria-invalid": ariaInvalidProp,
      "aria-describedby": ariaDescribedbyProp,
      locale: localeProp,
      className = "",
    },
    forwardedRef,
  ) {
    const locale = useToneLocale(localeProp);
    const isZh = isToneZhLocale(locale);
    const motionMode = useToneMotionMode();
    const reduced = motionMode !== "normal";
    const chipEnterTx = resolveToneTransition(TONE_SPRING_SNAPPY, motionMode);
    const chipExitTx = resolveToneTransition(TONE_EXIT_TRANSITION, motionMode);
    const fieldCtx = useToneFieldContext();
    const resolvedName = name ?? fieldCtx?.name;
    const formError = useToneFormError(resolvedName);
    const effectiveDisabled = Boolean(disabledProp ?? fieldCtx?.disabled);
    const effectiveRequired = Boolean(requiredProp ?? fieldCtx?.required);
    const effectiveId = idProp ?? fieldCtx?.controlId;
    const inheritedError = fieldCtx ? null : formError;
    const isControlled = controlledValue !== undefined;
    const [uncontrolledTags, setUncontrolledTags] = React.useState<string[]>(() => [
      ...defaultValue,
    ]);
    const value = isControlled ? controlledValue : uncontrolledTags;
    const [draft, setDraft] = React.useState("");
    const [armLast, setArmLast] = React.useState(false);
    const [liveAnnouncement, setLiveAnnouncement] = React.useState("");
    const inputRef = React.useRef<HTMLInputElement | null>(null);
    const isAriaInvalid = ariaInvalidProp === true || ariaInvalidProp === "true";
    const hasError =
      Boolean(error) || isAriaInvalid || Boolean(fieldCtx?.invalid) || Boolean(inheritedError);
    const errorMessage =
      typeof error === "string" && error.length > 0
        ? error
        : error === false
          ? undefined
          : (inheritedError ?? undefined);
    const showInlineError = Boolean(errorMessage && !fieldCtx?.errorMessage);
    const lastErrorRef = React.useRef<string | undefined>(errorMessage);
    if (errorMessage) lastErrorRef.current = errorMessage;
    const autoId = React.useId();
    const errorId = `${effectiveId ?? autoId}-err`;

    const setRefs = React.useCallback(
      (node: HTMLInputElement | null) => {
        inputRef.current = node;
        if (typeof forwardedRef === "function") forwardedRef(node);
        else if (forwardedRef) forwardedRef.current = node;
      },
      [forwardedRef],
    );

    const commitTags = (next: string[], msg?: string) => {
      if (!isControlled) setUncontrolledTags(next);
      onChange?.(next);
      if (msg) setLiveAnnouncement(msg);
    };

    const commitMany = (rawItems: string[]) => {
      if (effectiveDisabled) return;
      const next = [...value];
      let hitLimit = false;
      const added: string[] = [];
      for (const raw of rawItems) {
        const cleanedRaw = raw.trim();
        const clean = stripHash ? cleanedRaw.replace(/^#/, "") : cleanedRaw;
        if (!clean || next.includes(clean)) continue;
        if (next.length >= maxTags) {
          hitLimit = true;
          break;
        }
        next.push(clean);
        added.push(clean);
      }
      if (added.length > 0) {
        commitTags(
          next,
          hitLimit
            ? isZh
              ? `已添加 ${added.join("、")}，已达上限 ${maxTags} 个`
              : `Added ${added.join(", ")}. Reached maximum of ${maxTags} tags`
            : isZh
              ? `已添加 ${added.join("、")}`
              : `Added ${added.join(", ")}`,
        );
      } else if (hitLimit) {
        setLiveAnnouncement(
          isZh ? `已达上限 ${maxTags} 个标签` : `Maximum of ${maxTags} tags reached`,
        );
      }
      setDraft("");
      setArmLast(false);
      if (typeof window !== "undefined") {
        window.requestAnimationFrame(() => {
          inputRef.current?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
        });
      }
    };

    const commit = (raw: string) => commitMany([raw]);

    const describedBy =
      [
        ariaDescribedbyProp,
        fieldCtx?.descriptionId,
        fieldCtx?.errorId,
        errorMessage ? errorId : undefined,
      ]
        .filter(Boolean)
        .join(" ") || undefined;

    return (
      <div className="min-w-0">
        <span className="sr-only" aria-live="polite">
          {liveAnnouncement}
        </span>
        {resolvedName &&
          (value.length > 0 ? (
            value.map((tag) => (
              <input
                key={tag}
                type="hidden"
                name={resolvedName}
                value={tag}
                disabled={effectiveDisabled}
              />
            ))
          ) : (
            <input
              type="hidden"
              name={resolvedName}
              value=""
              disabled={effectiveDisabled}
              required={effectiveRequired}
            />
          ))}
        <div
          data-invalid={hasError ? "true" : undefined}
          data-disabled={effectiveDisabled ? "true" : undefined}
          style={
            {
              fontFamily: "var(--tone-font-sans)",
              "--tone-parent-radius": "var(--tone-radius-md)",
              "--tone-parent-pad": "4px",
            } as React.CSSProperties
          }
          onClick={() => {
            if (!effectiveDisabled) inputRef.current?.focus();
          }}
          className={toneCn(
            "tone-field-surface flex flex-wrap items-center gap-1.5 rounded-[var(--tone-radius-md)] px-3 py-1",
            size === "sm"
              ? "min-h-[var(--tone-control-h-sm)]"
              : size === "lg"
                ? "min-h-[var(--tone-control-h-lg)]"
                : "min-h-[var(--tone-control-h-md)]",
            effectiveDisabled ? "cursor-not-allowed" : "cursor-text",
            className,
          )}
        >
          <AnimatePresence mode="popLayout" initial={false}>
            {value.map((tag, idx) => {
              const isArmed = armLast && idx === value.length - 1;
              return (
                <motion.span
                  key={tag}
                  layout={!reduced}
                  initial={reduced ? { opacity: 0 } : { opacity: 0, scale: 0.9 }}
                  animate={{ opacity: 1, scale: 1 }}
                  exit={
                    reduced
                      ? { opacity: 0, transition: chipExitTx }
                      : { opacity: 0, scale: 0.9, transition: chipExitTx }
                  }
                  transition={chipEnterTx}
                  className={toneCn(
                    "inline-flex max-w-full items-center gap-1 rounded-[var(--tone-radius-concentric)] border px-2 py-0.5 text-[length:var(--tone-text-sm)] font-medium transition-colors duration-[var(--tone-dur-micro)] ease-[var(--tone-ease-out)]",
                    isArmed
                      ? "border-[var(--tone-danger)] bg-[var(--tone-danger-soft)] text-[var(--tone-danger-ink)]"
                      : "border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] text-[var(--tone-ink)]",
                  )}
                >
                  <span className="truncate">{tag}</span>
                  <button
                    type="button"
                    disabled={effectiveDisabled}
                    aria-label={isZh ? `移除 ${tag}` : `Remove ${tag}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      if (!effectiveDisabled) {
                        commitTags(
                          value.filter((t) => t !== tag),
                          isZh ? `已移除 ${tag}` : `Removed ${tag}`,
                        );
                      }
                    }}
                    className="tone-focus inline-flex h-4 w-4 shrink-0 cursor-pointer items-center justify-center rounded-[var(--tone-radius-sm)] text-[var(--tone-ink-muted)] transition-colors hover:text-[var(--tone-ink)] disabled:cursor-not-allowed [@media(hover:none),(pointer:coarse)]:-my-1 [@media(hover:none),(pointer:coarse)]:-me-1 [@media(hover:none),(pointer:coarse)]:h-6 [@media(hover:none),(pointer:coarse)]:w-6"
                  >
                    <X size={11} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                  </button>
                </motion.span>
              );
            })}
          </AnimatePresence>
          <input
            ref={setRefs}
            id={effectiveId}
            type="text"
            disabled={effectiveDisabled}
            aria-label={ariaLabelProp}
            aria-labelledby={ariaLabelledbyProp ?? (!ariaLabelProp ? fieldCtx?.labelId : undefined)}
            aria-invalid={hasError ? true : ariaInvalidProp}
            aria-describedby={describedBy}
            value={draft}
            onChange={(e) => {
              setDraft(e.target.value);
              setArmLast(false);
            }}
            onBlur={() => setArmLast(false)}
            onPaste={(e) => {
              if (effectiveDisabled) return;
              const pasted = e.clipboardData.getData("text");
              if (pasted && /[,，;；\n]/.test(pasted)) {
                e.preventDefault();
                commitMany(pasted.split(/[,，;；\n]+/));
              }
            }}
            onKeyDown={(e) => {
              if (effectiveDisabled) return;
              if (isImeComposing(e)) {
                if (e.key === "Enter") e.preventDefault();
                return;
              }
              if (e.key === "Enter" || e.key === "," || e.key === "，") {
                e.preventDefault();
                commit(draft);
              } else if (e.key === "Backspace" && !draft && value.length > 0) {
                if (armLast) {
                  const removed = value[value.length - 1];
                  commitTags(
                    value.slice(0, -1),
                    removed ? (isZh ? `已移除 ${removed}` : `Removed ${removed}`) : undefined,
                  );
                  setArmLast(false);
                } else {
                  setArmLast(true);
                }
              }
            }}
            placeholder={
              value.length === 0
                ? (placeholder ?? (isZh ? "输入标签后回车..." : "Type tag and press Enter..."))
                : value.length >= maxTags
                  ? isZh
                    ? `已达上限 ${maxTags}`
                    : `Max ${maxTags}`
                  : isZh
                    ? "添加..."
                    : "Add..."
            }
            className="tone-input-focus min-w-[88px] flex-1 bg-transparent text-[16px] text-[var(--tone-ink)] outline-none placeholder:text-[var(--tone-ink-faint)] disabled:cursor-not-allowed sm:text-[length:var(--tone-text-caption)]"
          />
          {value.length >= maxTags && (
            <span className="tone-tabular ms-auto shrink-0 text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
              {value.length}/{maxTags}
            </span>
          )}
        </div>
        <ToneCollapse open={showInlineError} unmountOnExit>
          <p
            id={errorId}
            role="alert"
            className="flex items-center gap-1.5 pt-1 text-[length:var(--tone-text-sm)] font-medium text-[var(--tone-danger-ink)]"
          >
            <AlertCircle size={12} strokeWidth={1.5} absoluteStrokeWidth className="shrink-0" />
            <span>{errorMessage ?? lastErrorRef.current}</span>
          </p>
        </ToneCollapse>
      </div>
    );
  },
);

ToneTagInput.displayName = "ToneTagInput";

export const TagInput = ToneTagInput;
export type TagInputProps = ToneTagInputProps;
