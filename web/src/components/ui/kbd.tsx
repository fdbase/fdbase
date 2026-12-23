"use client";
/* @tone-ui-primitive */

import * as React from "react";
import { toneCn } from "@/lib/tone-cn";

export type ToneKbdSize = "xs" | "sm" | "md";
export type ToneKbdVariant = "default" | "outline" | "ghost" | "plain" | "inverted";

export interface ToneKbdProps extends React.HTMLAttributes<HTMLElement> {
  size?: ToneKbdSize;
  variant?: ToneKbdVariant;
  inverted?: boolean;
}

const KBD_SIZE_CLASS: Record<ToneKbdSize, string> = {
  xs: "h-[18px] min-w-[18px] px-1 text-[length:var(--tone-text-xs)]",
  sm: "h-[22px] min-w-[22px] px-1.5 text-[length:var(--tone-text-xs)]",
  md: "h-[26px] min-w-[26px] px-2 text-[length:var(--tone-text-sm)]",
};

const KBD_PLAIN_SIZE_CLASS: Record<ToneKbdSize, string> = {
  xs: "h-auto min-w-0 px-0 text-[length:var(--tone-text-xs)]",
  sm: "h-auto min-w-0 px-0 text-[length:var(--tone-text-xs)]",
  md: "h-auto min-w-0 px-0 text-[length:var(--tone-text-sm)]",
};

export const ToneKbd = React.forwardRef<HTMLElement, ToneKbdProps>(function ToneKbd(
  { children, size = "sm", variant, inverted = false, className = "", style, ...rest },
  ref,
) {
  const resolvedVariant: ToneKbdVariant = variant ?? (inverted ? "inverted" : "default");

  const variantClass =
    resolvedVariant === "inverted"
      ? "border border-current/25 bg-current/12 text-current"
      : resolvedVariant === "outline"
        ? "border border-[var(--tone-border-control)] bg-transparent text-[var(--tone-ink-secondary)]"
        : resolvedVariant === "ghost"
          ? "border-0 bg-[var(--tone-bg-subtle)] text-[var(--tone-ink-secondary)]"
          : resolvedVariant === "plain"
            ? "border-0 bg-transparent shadow-none text-[var(--tone-ink-faint)]"
            : "tone-kbd border border-[var(--tone-border-control)] text-[var(--tone-ink-secondary)]";

  return (
    <kbd
      ref={ref}
      data-slot="kbd"
      data-size={size}
      data-variant={resolvedVariant}
      style={{ fontFamily: "var(--tone-font-kbd)", ...style }}
      className={toneCn(
        "tone-tabular inline-flex items-center justify-center align-middle font-medium whitespace-nowrap select-none",
        resolvedVariant === "plain" ? KBD_PLAIN_SIZE_CLASS[size] : KBD_SIZE_CLASS[size],
        "leading-none",
        resolvedVariant !== "plain" && "rounded-[var(--tone-radius-sm)]",
        variantClass,
        className,
      )}
      {...rest}
    >
      {children}
    </kbd>
  );
});

ToneKbd.displayName = "ToneKbd";

export interface ToneKbdGroupProps extends React.HTMLAttributes<HTMLElement> {
  separator?: React.ReactNode;
}

/** Optical grouping container for chord shortcuts like `⌘ + K` or `Ctrl + Shift + P`. */
export const ToneKbdGroup = React.forwardRef<HTMLElement, ToneKbdGroupProps>(function ToneKbdGroup(
  { children, separator, className = "", ...rest },
  ref,
) {
  const items = React.Children.toArray(children).filter(Boolean);
  return (
    <kbd
      ref={ref}
      data-slot="kbd-group"
      className={toneCn("inline-flex items-center gap-1 align-middle", className)}
      {...rest}
    >
      {separator !== undefined
        ? items.map((child, idx) => (
            <React.Fragment key={idx}>
              {idx > 0 && (
                <span
                  aria-hidden="true"
                  className="text-[length:var(--tone-text-xs)] text-[var(--tone-ink-faint)]"
                >
                  {separator}
                </span>
              )}
              {child}
            </React.Fragment>
          ))
        : items}
    </kbd>
  );
});

ToneKbdGroup.displayName = "ToneKbdGroup";

export const Kbd = ToneKbd;
export const KbdGroup = ToneKbdGroup;
export type KbdProps = ToneKbdProps;
export type KbdSize = ToneKbdSize;
export type KbdVariant = ToneKbdVariant;
export type KbdGroupProps = ToneKbdGroupProps;
