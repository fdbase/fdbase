"use client";

import * as React from "react";
import { toneCn } from "@/lib/tone-cn";

export interface ToneLabelProps extends React.LabelHTMLAttributes<HTMLLabelElement> {
  required?: boolean;
  optionalLabel?: string;
  disabled?: boolean;
}

/**
 * Accessible form label primitive with optional required marker, muted optional tag, and disabled styling.
 */
export const ToneLabel = React.forwardRef<HTMLLabelElement, ToneLabelProps>(function ToneLabel(
  { required = false, optionalLabel, disabled = false, className = "", style, children, ...rest },
  ref,
) {
  return (
    <label
      ref={ref}
      data-disabled={disabled ? "true" : undefined}
      style={{ fontFamily: "var(--tone-font-sans)", ...style }}
      className={toneCn(
        "inline-flex items-center gap-1 text-[length:var(--tone-text-caption)] leading-snug font-medium text-[var(--tone-ink-secondary)] select-none",
        disabled ? "cursor-not-allowed opacity-50" : "cursor-pointer",
        className,
      )}
      {...rest}
    >
      <span>{children}</span>
      {required && (
        <span aria-hidden="true" className="text-[var(--tone-danger)]">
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
