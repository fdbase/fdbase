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
    { title, footer, variant = "inset", className = "", style, children, ...rest },
    ref,
  ) {
    return (
      <div
        ref={ref}
        data-slot="list-group"
        data-tone-list-group={variant}
        style={{ fontFamily: "var(--tone-font-sans)", ...style }}
        className={toneCn("w-full min-w-0 space-y-1.5", className)}
        {...rest}
      >
        {title && (
          <div className="px-3.5 text-[length:var(--tone-text-sm)] font-medium text-[var(--tone-ink-muted)]">
            {title}
          </div>
        )}
        <div
          data-slot="list-group-items"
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

export type ToneListCellDensity = "compact" | "default" | "spacious";

export interface ToneListCellProps extends Omit<
  React.HTMLAttributes<HTMLDivElement>,
  "title" | "onClick"
> {
  title: React.ReactNode;
  description?: React.ReactNode;
  value?: React.ReactNode;
  leadingIcon?: React.ReactNode;
  /** Wrap `leadingIcon` in a subtle rounded tile (default `true`). Set `false` for avatars/radios. */
  iconSurface?: boolean;
  /** Interactive or decorative trailing slot rendered as a sibling (never nested inside `<button>`/`<a>`). */
  trailing?: React.ReactNode;
  /** Allow multi-line wrapping for CJK/long titles & descriptions (default `false`). */
  wrap?: boolean;
  /**
   * Stack `trailing` below title/description on `< sm` (`< 640px`) viewports (e.g. wide inputs/selects/segmented controls).
   * Even when omitted, cells with `trailing` automatically wrap on `< sm` before crushing `title` below 140px.
   */
  stackOnMobile?: boolean;
  density?: ToneListCellDensity;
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

const CELL_DENSITY_CLASS: Record<ToneListCellDensity, string> = {
  compact: "min-h-[40px] px-3.5 py-1.5 [@media(hover:none),(pointer:coarse)]:min-h-[44px]",
  default: "min-h-[52px] px-4 py-2.5",
  spacious: "min-h-[64px] px-4 py-3.5",
};

/**
 * Native mobile & desktop settings list cell (`ToneListCell`).
 * Uses a stretched overlay `<button>`/`<a>` action layer so interactive `trailing` controls
 * (switches, buttons, menus) never become illegally nested inside another interactive element.
 */
export const ToneListCell = React.forwardRef<HTMLDivElement, ToneListCellProps>(
  function ToneListCell(
    {
      title,
      description,
      value,
      leadingIcon,
      iconSurface = true,
      trailing,
      wrap = false,
      stackOnMobile = false,
      density = "default",
      showChevron,
      destructive = false,
      disabled = false,
      href,
      onClick,
      haptic = true,
      className = "",
      "aria-label": ariaLabelProp,
      ...rest
    },
    ref,
  ) {
    const titleId = React.useId();
    const descId = React.useId();
    const safeHref = sanitizeToneSafeHref(href);
    const interactive = !disabled && Boolean(onClick || safeHref);
    const resolvedChevron = showChevron ?? (interactive && !trailing);

    const handleActivate = () => {
      if (disabled) return;
      if (haptic) triggerToneHaptic("selection");
      onClick?.();
    };

    const hasTrailingBlock = value !== undefined || Boolean(trailing) || resolvedChevron;

    const rowClass = toneCn(
      "group/cell tone-tap-highlight-none relative flex w-full min-w-0 transition-colors duration-[var(--tone-dur-micro)]",
      stackOnMobile
        ? "flex-col items-stretch gap-2.5 sm:flex-row sm:items-center sm:gap-3"
        : trailing
          ? "flex-wrap items-center gap-x-3 gap-y-2 sm:flex-nowrap"
          : "items-center gap-3",
      CELL_DENSITY_CLASS[density],
      interactive &&
        "has-[>[data-slot=list-cell-action]:hover]:bg-[var(--tone-bg-hover)] has-[>[data-slot=list-cell-action]:active]:bg-[var(--tone-bg-active)]",
      disabled && "cursor-not-allowed opacity-45",
      className,
    );

    return (
      <div
        ref={ref}
        data-slot="list-cell"
        data-density={density}
        data-tone-list-cell="true"
        aria-disabled={disabled || undefined}
        className={rowClass}
        {...rest}
      >
        {safeHref && !disabled ? (
          <a
            data-slot="list-cell-action"
            href={safeHref}
            aria-label={ariaLabelProp}
            aria-labelledby={ariaLabelProp ? undefined : titleId}
            aria-describedby={description ? descId : undefined}
            onClick={handleActivate}
            className="tone-focus absolute inset-0 z-0 cursor-pointer outline-none"
          />
        ) : onClick ? (
          <button
            data-slot="list-cell-action"
            type="button"
            disabled={disabled}
            aria-label={ariaLabelProp}
            aria-labelledby={ariaLabelProp ? undefined : titleId}
            aria-describedby={description ? descId : undefined}
            onClick={handleActivate}
            className={toneCn(
              "tone-focus absolute inset-0 z-0 outline-none",
              disabled ? "cursor-not-allowed" : "cursor-pointer",
            )}
          />
        ) : null}

        <div
          className={toneCn(
            "pointer-events-none relative z-10 flex items-center gap-3",
            stackOnMobile
              ? "min-w-0 flex-1"
              : trailing
                ? "min-w-[min(140px,100%)] flex-1"
                : "min-w-0 flex-1",
          )}
        >
          {leadingIcon && (
            <span
              aria-hidden="true"
              className={toneCn(
                "inline-flex h-8 w-8 shrink-0 items-center justify-center",
                iconSurface && "rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-subtle)]",
                destructive ? "text-[var(--tone-danger-ink)]" : "text-[var(--tone-ink-secondary)]",
              )}
            >
              {leadingIcon}
            </span>
          )}

          <span className="min-w-0 flex-1 py-0.5 text-start">
            <span
              id={titleId}
              className={toneCn(
                "block text-[length:var(--tone-text-base)] font-medium",
                wrap ? "leading-snug break-words" : "truncate",
                destructive ? "text-[var(--tone-danger-ink)]" : "text-[var(--tone-ink)]",
              )}
            >
              {title}
            </span>
            {description && (
              <span
                id={descId}
                className={toneCn(
                  "mt-0.5 block text-[length:var(--tone-text-sm)] text-[var(--tone-ink-muted)]",
                  wrap ? "leading-relaxed break-words" : "truncate",
                )}
              >
                {description}
              </span>
            )}
          </span>
        </div>

        {hasTrailingBlock && (
          <span
            className={toneCn(
              "pointer-events-none relative z-10 flex max-w-full min-w-0 items-center gap-1.5",
              stackOnMobile ? "w-full sm:w-auto sm:shrink-0 sm:justify-end" : "shrink-0",
            )}
          >
            {value !== undefined && (
              <span
                className={toneCn(
                  "tone-tabular text-[length:var(--tone-text-caption)] text-[var(--tone-ink-muted)]",
                  wrap ? "max-w-[180px] text-end break-words" : "max-w-[140px] truncate",
                )}
              >
                {value}
              </span>
            )}
            {trailing && (
              <span
                className={toneCn(
                  "pointer-events-auto inline-flex max-w-full min-w-0 items-center gap-1.5",
                  stackOnMobile ? "w-full sm:w-auto sm:shrink-0" : "shrink-0",
                )}
              >
                {trailing}
              </span>
            )}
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
                    "transition-[color,transform] duration-[var(--tone-dur-micro)] ease-[var(--tone-ease-out)] group-has-[>[data-slot=list-cell-action]:hover]/cell:translate-x-0.5 group-has-[>[data-slot=list-cell-action]:hover]/cell:text-[var(--tone-ink-secondary)] rtl:group-has-[>[data-slot=list-cell-action]:hover]/cell:-translate-x-0.5",
                )}
              />
            )}
          </span>
        )}
      </div>
    );
  },
);

ToneListCell.displayName = "ToneListCell";

export const ListGroup = ToneListGroup;
export const ListCell = ToneListCell;
