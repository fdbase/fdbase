"use client";
/* @tone-ui-primitive */

import * as React from "react";
import { toneCn } from "@/lib/tone-cn";

export interface ToneLabelProps extends React.LabelHTMLAttributes<HTMLLabelElement> {
  required?: boolean;
  optionalLabel?: string;
  size?: "sm" | "md";
  disabled?: boolean;
}

/**
 * Accessible form label primitive with optional required marker, muted optional tag, and disabled styling.
 */
export const ToneLabel = React.forwardRef<HTMLLabelElement, ToneLabelProps>(function ToneLabel(
  {
    required = false,
    optionalLabel,
    size = "md",
    disabled = false,
    className = "",
    style,
    children,
    ...rest
  },
  ref,
) {
  const isInteractive = Boolean(rest.htmlFor);
  return (
    <label
      ref={ref}
      aria-disabled={disabled || undefined}
      data-disabled={disabled ? "true" : undefined}
      style={{ fontFamily: "var(--tone-font-sans)", ...style }}
      className={toneCn(
        "inline-flex items-center gap-1 leading-snug font-medium text-[var(--tone-ink-secondary)] select-none",
        size === "sm"
          ? "text-[length:var(--tone-text-sm)]"
          : "text-[length:var(--tone-text-caption)]",
        disabled
          ? "cursor-not-allowed opacity-[var(--tone-opacity-disabled,0.45)]"
          : isInteractive
            ? "cursor-pointer"
            : "cursor-default",
        className,
      )}
      {...rest}
    >
      <span>{children}</span>
      {required && (
        <span aria-hidden="true" className="text-[var(--tone-danger-ink)]">
          *
        </span>
      )}
      {!required && optionalLabel && (
        <span className="text-[length:var(--tone-text-sm)] font-normal text-[var(--tone-ink-muted)]">
          {optionalLabel}
        </span>
      )}
    </label>
  );
});

ToneLabel.displayName = "ToneLabel";

export const Label = ToneLabel;
export type LabelProps = ToneLabelProps;
