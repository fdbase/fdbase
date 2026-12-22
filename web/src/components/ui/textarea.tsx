"use client";

import * as React from "react";
import { toneCn } from "@/lib/tone-cn";
import { useToneFieldContext, useToneFormError } from "@/components/ui/field";
import { ToneCollapse } from "@/components/ui/presence";

export interface ToneTextareaProps extends React.TextareaHTMLAttributes<HTMLTextAreaElement> {
  size?: "sm" | "md" | "lg";
  surface?: "default" | "ghost";
  showCount?: boolean;
  error?: string | boolean | null;
}

export const ToneTextarea = React.forwardRef<HTMLTextAreaElement, ToneTextareaProps>(
  function ToneTextarea(
    {
      size = "md",
      surface = "default",
      showCount = false,
      error,
      maxLength,
      value,
      defaultValue,
      onChange,
      style,
      className = "",
      "aria-invalid": ariaInvalidProp,
      "aria-describedby": ariaDescribedbyProp,
      ...rest
    },
    ref,
  ) {
    const fieldCtx = useToneFieldContext();
    const resolvedName = rest.name ?? fieldCtx?.name;
    const formError = useToneFormError(resolvedName);
    const [uncontrolledLen, setUncontrolledLen] = React.useState(
      defaultValue !== undefined ? String(defaultValue).length : 0,
    );
    const errorId = React.useId();
    const isAriaInvalid = ariaInvalidProp === true || ariaInvalidProp === "true";
    const effectiveDisabled = Boolean(rest.disabled ?? fieldCtx?.disabled);
    const effectiveRequired = Boolean(rest.required ?? fieldCtx?.required);
    const effectiveId = rest.id ?? fieldCtx?.controlId;
    const inheritedError = fieldCtx ? null : formError;
    const hasError =
      Boolean(error) || isAriaInvalid || Boolean(fieldCtx?.invalid) || Boolean(inheritedError);
    const errorMessage =
      typeof error === "string" && error.length > 0
        ? error
        : error === false
          ? null
          : inheritedError;
    const showInlineError = Boolean(errorMessage && !fieldCtx?.errorMessage);
    const lastErrorRef = React.useRef<string | null>(errorMessage);
    if (errorMessage) lastErrorRef.current = errorMessage;
    const length = value !== undefined ? String(value).length : uncontrolledLen;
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
      <div className="w-full min-w-0">
        <textarea
          {...rest}
          ref={ref}
          id={effectiveId}
          name={resolvedName}
          disabled={effectiveDisabled}
          required={effectiveRequired}
          value={value}
          defaultValue={defaultValue}
          maxLength={maxLength}
          data-invalid={hasError ? "true" : undefined}
          data-disabled={effectiveDisabled ? "true" : undefined}
          aria-invalid={hasError ? true : ariaInvalidProp}
          aria-describedby={describedBy}
          onChange={(e) => {
            if (value === undefined) setUncontrolledLen(e.target.value.length);
            onChange?.(e);
          }}
          style={{ fontFamily: "var(--tone-font-sans)", ...style }}
          className={toneCn(
            "tone-input-focus tone-field-autosize w-full min-w-0 resize-none rounded-[var(--tone-radius-md)] text-[16px] leading-relaxed text-[var(--tone-ink)] outline-none",
            "placeholder:text-[var(--tone-ink-faint)] disabled:cursor-not-allowed",
            size === "sm"
              ? "min-h-[68px] px-2.5 py-1.5 sm:text-[length:var(--tone-text-sm)]"
              : size === "lg"
                ? "min-h-[108px] px-3.5 py-2.5 sm:text-[length:var(--tone-text-base)]"
                : "min-h-[84px] px-3 py-2 sm:text-[length:var(--tone-text-caption)]",
            surface === "ghost"
              ? hasError
                ? "border border-[var(--tone-danger)] bg-transparent shadow-none transition-[border-color,box-shadow,background-color] duration-[var(--tone-dur-micro)] ease-[var(--tone-ease-out)] focus:shadow-[var(--tone-shadow-danger-focus)] disabled:opacity-50"
                : "border border-transparent bg-transparent shadow-none transition-[border-color,box-shadow,background-color] duration-[var(--tone-dur-micro)] ease-[var(--tone-ease-out)] hover:bg-[var(--tone-bg-hover)] focus:border-[var(--tone-control-accent)] focus:bg-[var(--tone-bg-surface)] focus:shadow-[var(--tone-shadow-input-focus)] disabled:opacity-50"
              : "tone-field-surface",
            className,
          )}
        />
        {showCount ? (
          <div className="flex items-start justify-between gap-2 pt-1 text-[length:var(--tone-text-sm)]">
            <ToneCollapse open={showInlineError} unmountOnExit className="min-w-0 flex-1">
              <span
                id={errorId}
                role="alert"
                className="block font-medium text-[var(--tone-danger-ink)]"
              >
                {errorMessage ?? lastErrorRef.current}
              </span>
            </ToneCollapse>
            <span className="tone-tabular shrink-0 text-[length:var(--tone-text-sm)] text-[var(--tone-ink-muted)]">
              {length}
              {maxLength ? ` / ${maxLength}` : ""}
            </span>
          </div>
        ) : (
          <ToneCollapse open={showInlineError} unmountOnExit>
            <span
              id={errorId}
              role="alert"
              className="block pt-1 text-[length:var(--tone-text-sm)] font-medium text-[var(--tone-danger-ink)]"
            >
              {errorMessage ?? lastErrorRef.current}
            </span>
          </ToneCollapse>
        )}
      </div>
    );
  },
);

export const Textarea = ToneTextarea;
export type TextareaProps = ToneTextareaProps;
