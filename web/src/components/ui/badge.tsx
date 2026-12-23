"use client";
/* @tone-ui-primitive */

import { AlertTriangle, Check, Cpu, Info, SlidersHorizontal, X, XCircle } from "lucide-react";
import * as React from "react";
import { toneCn } from "@/lib/tone-cn";
import { isToneZhLocale, type ToneLocale } from "@/lib/tone-format";
import { TONE_ICON_STROKE } from "@/components/ui/icon-constants";
import { useToneLocale } from "@/lib/tone-runtime";

export type ToneBadgeTone =
  | "neutral"
  | "accent"
  | "info"
  | "success"
  | "warning"
  | "destructive"
  | "ai";

export type ToneBadgeShape = "rounded" | "pill";
export type ToneBadgeSize = "sm" | "md";

export interface ToneBadgeProps extends React.HTMLAttributes<HTMLSpanElement> {
  tone?: ToneBadgeTone;
  shape?: ToneBadgeShape;
  size?: ToneBadgeSize;
  /** Numeric count mode (automatically caps overflow as `${max}+`, e.g. `99+`). */
  count?: number;
  max?: number;
  /** Show a dismiss button (`onRemove` handler) turning the badge into a removable chip. */
  removable?: boolean;
  onRemove?: () => void;
  removeLabel?: string;
  locale?: ToneLocale;
  /**
   * Optical `1.5px` linear micro-icon replacing legacy status dots:
   * - Omit (`undefined`): semantic tones render their canonical `1.5px` linear icon.
   * - Pass a React element (e.g. `<Link2 />`, `<Clock />`, `<ToneSpinner />`): renders inline with your icon.
   * - Pass `null`: forces plain text without an icon.
   */
  icon?: React.ReactNode | null;
}

type BadgeIconComponent = React.ComponentType<{
  size?: number;
  strokeWidth?: number;
  absoluteStrokeWidth?: boolean;
  className?: string;
  "aria-hidden"?: boolean;
}>;

const BADGE_SEMANTIC_META: Record<
  ToneBadgeTone,
  {
    textClass: string;
    iconClass: string;
    defaultIcon?: BadgeIconComponent;
  }
> = {
  neutral: {
    textClass: "text-[var(--tone-ink-secondary)]",
    iconClass: "text-[var(--tone-ink-muted)]",
  },
  accent: {
    textClass: "text-[var(--tone-ink)]",
    iconClass: "text-[var(--tone-accent-ink)]",
    defaultIcon: SlidersHorizontal,
  },
  info: {
    textClass: "text-[var(--tone-ink)]",
    iconClass: "text-[var(--tone-ink-secondary)]",
    defaultIcon: Info,
  },
  success: {
    textClass: "text-[var(--tone-ink)]",
    iconClass: "text-[var(--tone-ink-secondary)]",
    defaultIcon: Check,
  },
  warning: {
    textClass: "text-[var(--tone-ink)]",
    iconClass: "text-[var(--tone-warning)]",
    defaultIcon: AlertTriangle,
  },
  destructive: {
    textClass: "text-[var(--tone-danger-ink)]",
    iconClass: "text-[var(--tone-danger)]",
    defaultIcon: XCircle,
  },
  ai: {
    textClass: "text-[var(--tone-ink)]",
    iconClass: "text-[var(--tone-ink-secondary)]",
    defaultIcon: Cpu,
  },
};

export const ToneBadge = React.forwardRef<HTMLSpanElement, ToneBadgeProps>(function ToneBadge(
  {
    tone = "neutral",
    shape = "rounded",
    size = "sm",
    count,
    max = 99,
    removable = false,
    onRemove,
    removeLabel,
    locale: localeProp,
    icon,
    className = "",
    style,
    children,
    ...rest
  },
  ref,
) {
  const isZh = isToneZhLocale(useToneLocale(localeProp));
  const meta = BADGE_SEMANTIC_META[tone] ?? BADGE_SEMANTIC_META.neutral;
  const iconPx = size === "md" ? 14 : 13;
  const DefaultIcon = meta.defaultIcon;
  const hasExplicitIcon = icon !== undefined && icon !== null;
  const isCountMode = typeof count === "number" && Number.isFinite(count);
  const rendersDefaultIcon = !isCountMode && icon === undefined && Boolean(DefaultIcon);
  const isIconic = !isCountMode && (tone !== "neutral" || hasExplicitIcon);

  const radiusClass =
    shape === "pill" ? "rounded-[var(--tone-radius-pill)]" : "rounded-[var(--tone-radius-sm)]";

  const sizeClass =
    size === "md"
      ? "text-[length:var(--tone-text-sm)] leading-5"
      : "text-[length:var(--tone-text-xs)] leading-4";

  const padClass = isCountMode ? "min-w-[20px] justify-center px-1.5 py-0.5" : "px-2 py-0.5";

  const surfaceClass = isIconic
    ? toneCn("gap-[5px] border-0 bg-transparent px-0 py-0", meta.textClass)
    : toneCn(
        "gap-1 border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] text-[var(--tone-ink-secondary)]",
        radiusClass,
        padClass,
      );

  const content = isCountMode ? (count > max ? `${max}+` : String(count)) : children;

  return (
    <span
      ref={ref}
      data-slot="badge"
      data-tone={tone}
      data-size={size}
      data-radius={shape}
      data-iconic={isIconic ? "true" : undefined}
      style={{ fontFamily: "var(--tone-font-sans)", ...style }}
      className={toneCn(
        "tone-badge tone-tabular inline-flex items-center font-medium whitespace-nowrap",
        sizeClass,
        surfaceClass,
        className,
      )}
      {...rest}
    >
      {hasExplicitIcon ? (
        <span
          aria-hidden="true"
          className={toneCn(
            "tone-badge-icon inline-flex shrink-0 items-center justify-center [&_svg]:h-[13px] [&_svg]:w-[13px]",
            size === "md" && "[&_svg]:h-[14px] [&_svg]:w-[14px]",
            meta.iconClass,
          )}
        >
          {icon}
        </span>
      ) : rendersDefaultIcon && DefaultIcon ? (
        <span
          aria-hidden="true"
          className={toneCn(
            "tone-badge-icon inline-flex shrink-0 items-center justify-center",
            meta.iconClass,
          )}
        >
          <DefaultIcon size={iconPx} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
        </span>
      ) : null}
      {content}
      {removable && (
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            onRemove?.();
          }}
          aria-label={removeLabel ?? (isZh ? "移除标签" : "Remove badge")}
          className="tone-focus ms-0.5 inline-flex h-4 w-4 shrink-0 cursor-pointer items-center justify-center rounded-full opacity-70 transition-opacity duration-[var(--tone-dur-micro)] hover:opacity-100"
        >
          <X size={11} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth aria-hidden="true" />
        </button>
      )}
    </span>
  );
});

ToneBadge.displayName = "ToneBadge";

export const Badge = ToneBadge;
export type BadgeProps = ToneBadgeProps;
export type BadgeTone = ToneBadgeTone;
export type BadgeShape = ToneBadgeShape;
export type BadgeSize = ToneBadgeSize;
