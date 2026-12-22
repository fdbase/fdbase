"use client";
/* @tone-ui-primitive */
import { AlertCircle, AlertTriangle, CheckCircle2, Cpu, Info, X } from "lucide-react";
import * as React from "react";
import { toneCn } from "@/lib/tone-cn";
import type { ToneLocale } from "@/lib/tone-format";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { useToneLocale } from "@/lib/tone-runtime";
import { ToneButton } from "@/components/ui/button";
import { ToneCollapse } from "@/components/ui/presence";

export type ToneBannerTone = "neutral" | "info" | "success" | "warning" | "destructive" | "ai";

export interface ToneBannerProps extends React.HTMLAttributes<HTMLDivElement> {
  tone?: ToneBannerTone;
  title?: string;
  children?: React.ReactNode;
  icon?: React.ReactNode;
  action?: React.ReactNode;
  dismissible?: boolean;
  onDismiss?: () => void;
  sticky?: boolean;
  locale?: ToneLocale;
}

/**
 * Full-width page-level announcement banner on calm architectural neutral paper with 1.5px optical
 * semantic icons (exception-only hue on warning/destructive), action slot, and dismissible state.
 */
export const ToneBanner = React.forwardRef<HTMLDivElement, ToneBannerProps>(function ToneBanner(
  {
    tone = "neutral",
    title,
    children,
    icon,
    action,
    dismissible = false,
    onDismiss,
    sticky = false,
    locale: localeProp,
    className = "",
    style,
    ...rest
  },
  ref,
) {
  const isZh = useToneLocale(localeProp) === "zh";
  const [dismissed, setDismissed] = React.useState(false);

  const palette = {
    neutral: {
      surface:
        "border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] text-[var(--tone-ink-secondary)]",
      titleColor: "var(--tone-ink)",
      defaultIcon: (
        <Info
          size={15}
          strokeWidth={TONE_ICON_STROKE}
          absoluteStrokeWidth
          className="shrink-0 text-[var(--tone-ink-muted)]"
        />
      ),
    },
    info: {
      surface:
        "border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] text-[var(--tone-ink-secondary)]",
      titleColor: "var(--tone-ink)",
      defaultIcon: (
        <Info
          size={15}
          strokeWidth={TONE_ICON_STROKE}
          absoluteStrokeWidth
          className="shrink-0 text-[var(--tone-ink-secondary)]"
        />
      ),
    },
    success: {
      surface:
        "border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] text-[var(--tone-ink-secondary)]",
      titleColor: "var(--tone-ink)",
      defaultIcon: (
        <CheckCircle2
          size={15}
          strokeWidth={TONE_ICON_STROKE}
          absoluteStrokeWidth
          className="shrink-0 text-[var(--tone-ink-secondary)]"
        />
      ),
    },
    warning: {
      surface:
        "border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] text-[var(--tone-ink-secondary)]",
      titleColor: "var(--tone-ink)",
      defaultIcon: (
        <AlertTriangle
          size={15}
          strokeWidth={TONE_ICON_STROKE}
          absoluteStrokeWidth
          className="shrink-0 text-[var(--tone-warning)]"
        />
      ),
    },
    destructive: {
      surface:
        "border-[var(--tone-danger-border)] bg-[var(--tone-bg-subtle)] text-[var(--tone-ink-secondary)]",
      titleColor: "var(--tone-danger-ink)",
      defaultIcon: (
        <AlertCircle
          size={15}
          strokeWidth={TONE_ICON_STROKE}
          absoluteStrokeWidth
          className="shrink-0 text-[var(--tone-danger)]"
        />
      ),
    },
    ai: {
      surface:
        "border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] text-[var(--tone-ink-secondary)]",
      titleColor: "var(--tone-ink)",
      defaultIcon: (
        <Cpu
          size={15}
          strokeWidth={TONE_ICON_STROKE}
          absoluteStrokeWidth
          className="shrink-0 text-[var(--tone-ink-secondary)]"
        />
      ),
    },
  }[tone];

  const bannerNode = (
    <div
      ref={ref}
      role={tone === "destructive" ? "alert" : "region"}
      data-slot="banner"
      data-tone={tone}
      aria-label={title ?? (isZh ? "系统通知横幅" : "Announcement banner")}
      style={{
        fontFamily: "var(--tone-font-sans)",
        ...(sticky && !dismissible ? { zIndex: "var(--tone-z-sticky, 20)" } : {}),
        ...style,
      }}
      className={toneCn(
        "flex w-full min-w-0 flex-wrap items-center justify-between gap-x-4 gap-y-2 border-y px-4 py-2.5 text-[length:var(--tone-text-caption)]",
        sticky && !dismissible && "sticky top-0",
        palette.surface,
        className,
      )}
      {...rest}
    >
      <div className="flex min-w-0 flex-1 items-center gap-2.5">
        {icon ?? palette.defaultIcon}
        <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
          {title && (
            <span style={{ color: palette.titleColor }} className="font-semibold">
              {title}
            </span>
          )}
          {children && <span className="leading-snug">{children}</span>}
        </div>
      </div>

      {(action || dismissible) && (
        <div className="flex shrink-0 items-center gap-2">
          {action}
          {dismissible && (
            <ToneButton
              variant="ghost"
              size="icon-sm"
              onClick={() => {
                setDismissed(true);
                onDismiss?.();
              }}
              aria-label={isZh ? "关闭横幅" : "Dismiss banner"}
              className="tone-overlay-close tone-touch-target"
            >
              <X size={14} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
            </ToneButton>
          )}
        </div>
      )}
    </div>
  );

  if (!dismissible) return bannerNode;

  return (
    <ToneCollapse
      open={!dismissed}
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
