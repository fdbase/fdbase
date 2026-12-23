"use client";
/* @tone-ui-primitive */

import { AlertCircle, AlertTriangle, CheckCircle2, Cpu, Info, X } from "lucide-react";
import * as React from "react";
import { toneCn } from "@/lib/tone-cn";
import { isToneZhLocale, type ToneLocale } from "@/lib/tone-format";
import { TONE_ICON_STROKE } from "@/components/ui/icon-constants";
import { useToneLocale } from "@/lib/tone-runtime";
import { ToneButton } from "@/components/ui/button";
import { ToneCollapse } from "@/components/ui/presence";

/** Semantic banner tone (`"destructive"` canonical; `"danger"` kept as backward-compatible alias). */
export type ToneBannerTone =
  | "neutral"
  | "info"
  | "success"
  | "warning"
  | "destructive"
  | "danger"
  | "ai";

type ResolvedBannerTone = Exclude<ToneBannerTone, "danger">;

export type ToneBannerVariant = "default" | "accent" | "solid";

export interface ToneBannerProps extends Omit<React.HTMLAttributes<HTMLDivElement>, "title"> {
  tone?: ToneBannerTone;
  variant?: ToneBannerVariant;
  size?: "sm" | "md";
  title?: React.ReactNode;
  children?: React.ReactNode;
  icon?: React.ReactNode;
  action?: React.ReactNode;
  dismissible?: boolean;
  /** Controlled visibility when `dismissible` is enabled. */
  open?: boolean;
  defaultOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
  onDismiss?: () => void;
  sticky?: boolean;
  locale?: ToneLocale;
}

const BANNER_TONE_META: Record<
  ResolvedBannerTone,
  {
    surface: string;
    accentSurface: string;
    titleClass: string;
    iconClass: string;
    icon: React.ComponentType<{
      size?: number;
      strokeWidth?: number;
      absoluteStrokeWidth?: boolean;
      className?: string;
    }>;
  }
> = {
  neutral: {
    surface:
      "border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] text-[var(--tone-ink-secondary)]",
    accentSurface:
      "border-[var(--tone-border-strong)] bg-[var(--tone-bg-recessed)] text-[var(--tone-ink-secondary)]",
    titleClass: "text-[var(--tone-ink)]",
    iconClass: "text-[var(--tone-ink-muted)]",
    icon: Info,
  },
  info: {
    surface:
      "border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] text-[var(--tone-ink-secondary)]",
    accentSurface:
      "border-[var(--tone-info-border)] bg-[var(--tone-info-soft)] text-[var(--tone-ink-secondary)]",
    titleClass: "text-[var(--tone-ink)]",
    iconClass: "text-[var(--tone-ink-secondary)]",
    icon: Info,
  },
  success: {
    surface:
      "border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] text-[var(--tone-ink-secondary)]",
    accentSurface:
      "border-[var(--tone-success-border)] bg-[var(--tone-success-soft)] text-[var(--tone-ink-secondary)]",
    titleClass: "text-[var(--tone-ink)]",
    iconClass: "text-[var(--tone-ink-secondary)]",
    icon: CheckCircle2,
  },
  warning: {
    surface:
      "border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] text-[var(--tone-ink-secondary)]",
    accentSurface:
      "border-[var(--tone-warning-border)] bg-[var(--tone-warning-soft)] text-[var(--tone-ink-secondary)]",
    titleClass: "text-[var(--tone-ink)]",
    iconClass: "text-[var(--tone-warning)]",
    icon: AlertTriangle,
  },
  destructive: {
    surface:
      "border-[var(--tone-danger-border)] bg-[var(--tone-bg-subtle)] text-[var(--tone-ink-secondary)]",
    accentSurface:
      "border-[var(--tone-danger-border)] bg-[var(--tone-danger-soft)] text-[var(--tone-ink-secondary)]",
    titleClass: "text-[var(--tone-danger-ink)]",
    iconClass: "text-[var(--tone-danger)]",
    icon: AlertCircle,
  },
  ai: {
    surface:
      "border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] text-[var(--tone-ink-secondary)]",
    accentSurface:
      "border-[var(--tone-border-strong)] bg-[var(--tone-bg-recessed)] text-[var(--tone-ink-secondary)]",
    titleClass: "text-[var(--tone-ink)]",
    iconClass: "text-[var(--tone-ink-secondary)]",
    icon: Cpu,
  },
};

/**
 * Full-width page-level announcement banner on calm architectural neutral paper with module-scoped
 * semantic palette, 1.5px optical icons, controlled/uncontrolled dismissal, and `accent`/`solid` variants.
 */
export const ToneBanner = React.forwardRef<HTMLDivElement, ToneBannerProps>(function ToneBanner(
  {
    tone = "neutral",
    variant = "default",
    size = "md",
    title,
    children,
    icon,
    action,
    dismissible = false,
    open: controlledOpen,
    defaultOpen = true,
    onOpenChange,
    onDismiss,
    sticky = false,
    role: roleProp,
    locale: localeProp,
    className = "",
    style,
    ...rest
  },
  ref,
) {
  const isZh = isToneZhLocale(useToneLocale(localeProp));
  const isControlled = controlledOpen !== undefined;
  const [uncontrolledOpen, setUncontrolledOpen] = React.useState(defaultOpen);
  const isOpen = isControlled ? controlledOpen : uncontrolledOpen;

  const resolvedTone: ResolvedBannerTone = tone === "danger" ? "destructive" : tone;
  const meta = BANNER_TONE_META[resolvedTone] ?? BANNER_TONE_META.neutral;
  const IconComp = meta.icon;

  const isSolid = variant === "solid";
  const surfaceClass = isSolid
    ? resolvedTone === "destructive"
      ? "border-transparent bg-[var(--tone-danger-solid)] text-[var(--tone-ink-on-danger)]"
      : "border-transparent bg-[var(--tone-primary)] text-[var(--tone-ink-on-primary)]"
    : variant === "accent"
      ? meta.accentSurface
      : meta.surface;

  const handleDismiss = () => {
    if (!isControlled) setUncontrolledOpen(false);
    onOpenChange?.(false);
    onDismiss?.();
  };

  const resolvedRole =
    roleProp ?? (resolvedTone === "destructive" ? "alert" : title ? "region" : "note");
  const resolvedAriaLabel =
    typeof title === "string" && title.trim().length > 0
      ? title
      : resolvedRole === "region"
        ? isZh
          ? "系统通知横幅"
          : "Announcement banner"
        : undefined;

  const bannerNode = (
    <div
      ref={ref}
      role={resolvedRole}
      data-slot="banner"
      data-tone={resolvedTone}
      data-variant={variant}
      data-size={size}
      aria-label={resolvedAriaLabel}
      style={{
        fontFamily: "var(--tone-font-sans)",
        ...(sticky && !dismissible && !isControlled ? { zIndex: "var(--tone-z-sticky, 20)" } : {}),
        ...style,
      }}
      className={toneCn(
        "flex w-full min-w-0 flex-wrap items-center justify-between gap-x-4 gap-y-2 border-y px-4 text-[length:var(--tone-text-caption)]",
        size === "sm" ? "py-1.5" : "py-2.5",
        sticky && !dismissible && !isControlled && "sticky top-0",
        surfaceClass,
        className,
      )}
      {...rest}
    >
      <div className="flex min-w-0 flex-1 items-center gap-2.5">
        {icon ?? (
          <IconComp
            size={15}
            strokeWidth={TONE_ICON_STROKE}
            absoluteStrokeWidth
            aria-hidden="true"
            className={toneCn("shrink-0", isSolid ? "text-current opacity-90" : meta.iconClass)}
          />
        )}
        <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
          {title && (
            <span className={toneCn("font-semibold", isSolid ? "text-current" : meta.titleClass)}>
              {title}
            </span>
          )}
          {children && (
            <span className={toneCn("leading-snug", isSolid && "opacity-90")}>{children}</span>
          )}
        </div>
      </div>

      {(action || dismissible) && (
        <div className="flex shrink-0 items-center gap-2">
          {action}
          {dismissible && (
            <ToneButton
              variant="ghost"
              size="icon-sm"
              onClick={handleDismiss}
              aria-label={isZh ? "关闭横幅" : "Dismiss banner"}
              className={toneCn(
                "tone-overlay-close tone-touch-target",
                isSolid && "text-current hover:bg-current/15 hover:text-current",
              )}
            >
              <X size={14} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
            </ToneButton>
          )}
        </div>
      )}
    </div>
  );

  if (!dismissible && !isControlled) return bannerNode;

  return (
    <ToneCollapse
      open={isOpen}
      unmountOnExit
      className={sticky ? "sticky top-0 w-full" : "w-full"}
      style={sticky ? { zIndex: "var(--tone-z-sticky, 20)" } : undefined}
    >
      {bannerNode}
    </ToneCollapse>
  );
});

ToneBanner.displayName = "ToneBanner";

export const Banner = ToneBanner;
export type BannerProps = ToneBannerProps;
export type BannerTone = ToneBannerTone;
export type BannerVariant = ToneBannerVariant;
