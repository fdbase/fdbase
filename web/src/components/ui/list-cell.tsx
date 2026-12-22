"use client";
/* @tone-ui-primitive */

import { ChevronRight } from "lucide-react";
import * as React from "react";
import { toneCn } from "@/lib/tone-cn";
import { sanitizeToneSafeHref } from "@/lib/tone-format";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { triggerToneHaptic } from "@/lib/tone-runtime";

export interface ToneListGroupProps extends Omit<React.HTMLAttributes<HTMLDivElement>, "title"> {
  /** Optional concise group header label. */
  title?: React.ReactNode;
  /** Optional concise group footnote beneath the card. */
  footer?: React.ReactNode;
  /** `"inset"` renders an iOS Inset Grouped rounded card; `"plain"` renders edge-to-edge rails. */
  variant?: "inset" | "plain";
}

/**
 * iOS Inset Grouped / Settings list container (`ToneListGroup`) pairing generous touch rows
 * with quiet tonal surface separation and hairline internal dividers.
 */
export const ToneListGroup = React.forwardRef<HTMLDivElement, ToneListGroupProps>(
  function ToneListGroup(
    { title, footer, variant = "inset", className = "", children, ...rest },
    ref,
  ) {
    return (
      <div
        ref={ref}
        data-tone-list-group={variant}
        style={{ fontFamily: "var(--tone-font-sans)" }}
        className={toneCn("w-full min-w-0 space-y-1.5", className)}
        {...rest}
      >
        {title && (
          <div className="px-3.5 text-[length:var(--tone-text-sm)] font-medium text-[var(--tone-ink-muted)]">
            {title}
          </div>
        )}
        <div
          data-slot={variant === "inset" ? "card" : undefined}
          className={toneCn(
            "divide-y divide-[var(--tone-border-subtle)] overflow-hidden",
            variant === "inset"
              ? "tone-card"
              : "border-y border-[var(--tone-border-subtle)] bg-[var(--tone-bg-surface)]",
          )}
        >
          {children}
        </div>
        {footer && (
          <div className="px-3.5 text-[length:var(--tone-text-sm)] text-[var(--tone-ink-muted)]">
            {footer}
          </div>
        )}
      </div>
    );
  },
);

ToneListGroup.displayName = "ToneListGroup";

export interface ToneListCellProps {
  title: React.ReactNode;
  description?: React.ReactNode;
  value?: React.ReactNode;
  leadingIcon?: React.ReactNode;
  trailing?: React.ReactNode;
  /** Render a trailing disclosure chevron (defaults to `true` when `onClick` or `href` is set). */
  showChevron?: boolean;
  /** Destructive red text styling (e.g. Sign out / Delete account). */
  destructive?: boolean;
  disabled?: boolean;
  href?: string;
  onClick?: () => void;
  haptic?: boolean;
  className?: string;
}

/**
 * Native mobile list cell (`ToneListCell`) with 48px minimum touch target height, leading icon slot,
 * bilingual title/description, tabular right-aligned value, optional custom trailing control, and chevron.
 */
export const ToneListCell = React.forwardRef<HTMLElement, ToneListCellProps>(function ToneListCell(
  {
    title,
    description,
    value,
    leadingIcon,
    trailing,
    showChevron,
    destructive = false,
    disabled = false,
    href,
    onClick,
    haptic = true,
    className = "",
  },
  ref,
) {
  const interactive = !disabled && Boolean(onClick || href);
  const resolvedChevron = showChevron ?? (interactive && !trailing);

  const inner = (
    <>
      {leadingIcon && (
        <span
          aria-hidden="true"
          className={toneCn(
            "inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-subtle)]",
            destructive ? "text-[var(--tone-danger-ink)]" : "text-[var(--tone-ink-secondary)]",
          )}
        >
          {leadingIcon}
        </span>
      )}

      <span className="min-w-0 flex-1 py-0.5 text-left">
        <span
          className={toneCn(
            "block truncate text-[length:var(--tone-text-base)] font-medium",
            destructive ? "text-[var(--tone-danger-ink)]" : "text-[var(--tone-ink)]",
          )}
        >
          {title}
        </span>
        {description && (
          <span className="mt-0.5 block truncate text-[length:var(--tone-text-sm)] text-[var(--tone-ink-muted)]">
            {description}
          </span>
        )}
      </span>

      {(value !== undefined || trailing || resolvedChevron) && (
        <span className="flex shrink-0 items-center gap-1.5">
          {value !== undefined && (
            <span className="tone-tabular max-w-[140px] truncate text-[length:var(--tone-text-caption)] text-[var(--tone-ink-muted)]">
              {value}
            </span>
          )}
          {trailing}
          {resolvedChevron && (
            <ChevronRight
              size={15}
              strokeWidth={TONE_ICON_STROKE}
              absoluteStrokeWidth
              aria-hidden="true"
              className={toneCn(
                "tone-rtl-flip shrink-0 text-[var(--tone-ink-faint)]",
                interactive &&
                  !disabled &&
                  "transition-[color,transform] duration-[var(--tone-dur-micro)] ease-[var(--tone-ease-out)] group-hover/cell:translate-x-0.5 group-hover/cell:text-[var(--tone-ink-secondary)] rtl:group-hover/cell:-translate-x-0.5",
              )}
            />
          )}
        </span>
      )}
    </>
  );

  const rowClass = toneCn(
    "group/cell tone-focus tone-tap-highlight-none flex min-h-[52px] w-full items-center gap-3 px-4 py-2.5 transition-colors duration-[var(--tone-dur-micro)]",
    interactive &&
      "cursor-pointer hover:bg-[var(--tone-bg-hover)] active:bg-[var(--tone-bg-active)]",
    disabled && "cursor-not-allowed opacity-45",
    className,
  );

  const safeHref = sanitizeToneSafeHref(href);
  if (safeHref && !disabled) {
    return (
      <a
        ref={ref as React.Ref<HTMLAnchorElement>}
        href={safeHref}
        data-tone-list-cell="true"
        onClick={() => {
          if (haptic) triggerToneHaptic("selection");
          onClick?.();
        }}
        className={rowClass}
      >
        {inner}
      </a>
    );
  }

  if (onClick) {
    return (
      <button
        ref={ref as React.Ref<HTMLButtonElement>}
        type="button"
        disabled={disabled}
        data-tone-list-cell="true"
        onClick={() => {
          if (disabled) return;
          if (haptic) triggerToneHaptic("selection");
          onClick();
        }}
        className={rowClass}
      >
        {inner}
      </button>
    );
  }

  return (
    <div
      ref={ref as React.Ref<HTMLDivElement>}
      data-tone-list-cell="true"
      aria-disabled={disabled || undefined}
      className={rowClass}
    >
      {inner}
    </div>
  );
});

ToneListCell.displayName = "ToneListCell";

export const ListGroup = ToneListGroup;
export const ListCell = ToneListCell;
