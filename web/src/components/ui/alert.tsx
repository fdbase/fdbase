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

/** Semantic alert tone (`"destructive"` canonical; `"danger"` kept as backward-compatible alias). */
export type ToneAlertTone =
  | "neutral"
  | "info"
  | "success"
  | "warning"
  | "destructive"
  | "danger"
  | "ai";

type ResolvedAlertTone = Exclude<ToneAlertTone, "danger">;

export type ToneAlertVariant = "default" | "outline" | "soft";

export interface ToneAlertProps extends Omit<React.HTMLAttributes<HTMLDivElement>, "title"> {
  tone?: ToneAlertTone;
  variant?: ToneAlertVariant;
  title?: React.ReactNode;
  icon?: React.ReactNode;
  children?: React.ReactNode;
  action?: React.ReactNode;
  dismissible?: boolean;
  /** Controlled visibility when `dismissible` is enabled. */
  open?: boolean;
  defaultOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
  onDismiss?: () => void;
  /** Set `true` for dynamically injected non-destructive alerts so screen readers announce via `role="status"`. */
  live?: boolean;
  locale?: ToneLocale;
}

const ALERT_TONE_MAP: Record<
  ResolvedAlertTone,
  {
    titleClass: string;
    iconClass: string;
    softClass: string;
    icon: React.ComponentType<{
      size?: number;
      strokeWidth?: number;
      absoluteStrokeWidth?: boolean;
      className?: string;
    }>;
  }
> = {
  neutral: {
    titleClass: "text-[var(--tone-ink)]",
    iconClass: "text-[var(--tone-ink-muted)]",
    softClass: "",
    icon: Info,
  },
  info: {
    titleClass: "text-[var(--tone-ink)]",
    iconClass: "text-[var(--tone-ink-secondary)]",
    softClass: "border-[var(--tone-info-border)] bg-[var(--tone-info-soft)]",
    icon: Info,
  },
  success: {
    titleClass: "text-[var(--tone-ink)]",
    iconClass: "text-[var(--tone-ink-secondary)]",
    softClass: "border-[var(--tone-success-border)] bg-[var(--tone-success-soft)]",
    icon: CheckCircle2,
  },
  warning: {
    titleClass: "text-[var(--tone-ink)]",
    iconClass: "text-[var(--tone-warning)]",
    softClass: "border-[var(--tone-warning-border)] bg-[var(--tone-warning-soft)]",
    icon: AlertTriangle,
  },
  destructive: {
    titleClass: "text-[var(--tone-danger-ink)]",
    iconClass: "text-[var(--tone-danger)]",
    softClass: "border-[var(--tone-danger-border)] bg-[var(--tone-danger-soft)]",
    icon: AlertCircle,
  },
  ai: {
    titleClass: "text-[var(--tone-ink)]",
    iconClass: "text-[var(--tone-ink-secondary)]",
    softClass: "border-[var(--tone-border-strong)] bg-[var(--tone-bg-subtle)]",
    icon: Cpu,
  },
};

export const ToneAlert = React.forwardRef<HTMLDivElement, ToneAlertProps>(function ToneAlert(
  {
    tone = "neutral",
    variant = "default",
    title,
    icon,
    children,
    action,
    dismissible = false,
    open: controlledOpen,
    defaultOpen = true,
    onOpenChange,
    onDismiss,
    live = false,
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

  const resolvedTone: ResolvedAlertTone = tone === "danger" ? "destructive" : tone;
  const meta = ALERT_TONE_MAP[resolvedTone] ?? ALERT_TONE_MAP.neutral;
  const IconComp = meta.icon;
  const hasMultiBlock = Boolean(title && children);

  const handleDismiss = () => {
    if (!isControlled) setUncontrolledOpen(false);
    onOpenChange?.(false);
    onDismiss?.();
  };

  // Reserve `role="alert"` for destructive errors and `role="status"` for live updates;
  // static informational notices default to `role="note"` so initial page load stays quiet.
  const resolvedRole =
    roleProp ?? (resolvedTone === "destructive" ? "alert" : live ? "status" : "note");

  const alertNode = (
    <div
      ref={ref}
      role={resolvedRole}
      data-slot="alert"
      data-tone={resolvedTone}
      data-variant={variant}
      style={{ fontFamily: "var(--tone-font-sans)", ...style }}
      className={toneCn(
        "tone-alert-surface flex justify-between gap-3 px-3.5 py-2.5 text-[length:var(--tone-text-caption)]",
        variant === "outline" && "bg-transparent",
        variant === "soft" && meta.softClass,
        hasMultiBlock ? "items-start" : "items-center",
        className,
      )}
      {...rest}
    >
      <div
        data-multiline={hasMultiBlock ? "true" : undefined}
        style={{ "--tone-control-size": "15px" } as React.CSSProperties}
        className="tone-control-row min-w-0 flex-1"
      >
        {icon !== undefined ? (
          <span
            aria-hidden="true"
            className={toneCn("tone-control-row-leading inline-flex shrink-0", meta.iconClass)}
          >
            {icon}
          </span>
        ) : (
          <IconComp
            size={15}
            strokeWidth={TONE_ICON_STROKE}
            absoluteStrokeWidth
            aria-hidden="true"
            className={toneCn("tone-control-row-leading shrink-0", meta.iconClass)}
          />
        )}
        <div className="tone-control-row-body min-w-0 space-y-0.5">
          {title && (
            <div
              className={toneCn(
                "font-semibold tracking-[var(--tone-tracking-heading)]",
                meta.titleClass,
              )}
            >
              {title}
            </div>
          )}
          {children && (
            <div className="leading-relaxed text-[var(--tone-ink-secondary)]">{children}</div>
          )}
        </div>
      </div>
      {(action || dismissible) && (
        <div className="flex shrink-0 items-center gap-1.5">
          {action}
          {dismissible && (
            <ToneButton
              variant="ghost"
              size="icon-sm"
              onClick={handleDismiss}
              aria-label={isZh ? "关闭提示" : "Dismiss"}
              className="tone-overlay-close tone-touch-target"
            >
              <X size={14} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
            </ToneButton>
          )}
        </div>
      )}
    </div>
  );

  if (!dismissible && !isControlled) return alertNode;

  return (
    <ToneCollapse open={isOpen} unmountOnExit>
      {alertNode}
    </ToneCollapse>
  );
});

ToneAlert.displayName = "ToneAlert";

export const Alert = ToneAlert;
export type AlertTone = ToneAlertTone;
export type AlertVariant = ToneAlertVariant;
export type AlertProps = ToneAlertProps;
