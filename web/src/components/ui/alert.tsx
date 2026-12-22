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

export type ToneAlertTone = "neutral" | "info" | "success" | "warning" | "destructive" | "ai";

export interface ToneAlertProps extends React.HTMLAttributes<HTMLDivElement> {
  tone?: ToneAlertTone;
  title?: string;
  children?: React.ReactNode;
  action?: React.ReactNode;
  dismissible?: boolean;
  onDismiss?: () => void;
  locale?: ToneLocale;
}

const ALERT_TONE_MAP: Record<
  ToneAlertTone,
  {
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
    titleClass: "text-[var(--tone-ink)]",
    iconClass: "text-[var(--tone-ink-muted)]",
    icon: Info,
  },
  info: {
    titleClass: "text-[var(--tone-ink)]",
    iconClass: "text-[var(--tone-ink-secondary)]",
    icon: Info,
  },
  success: {
    titleClass: "text-[var(--tone-ink)]",
    iconClass: "text-[var(--tone-ink-secondary)]",
    icon: CheckCircle2,
  },
  warning: {
    titleClass: "text-[var(--tone-ink)]",
    iconClass: "text-[var(--tone-warning)]",
    icon: AlertTriangle,
  },
  destructive: {
    titleClass: "text-[var(--tone-danger-ink)]",
    iconClass: "text-[var(--tone-danger)]",
    icon: AlertCircle,
  },
  ai: {
    titleClass: "text-[var(--tone-ink)]",
    iconClass: "text-[var(--tone-ink-secondary)]",
    icon: Cpu,
  },
};

export const ToneAlert = React.forwardRef<HTMLDivElement, ToneAlertProps>(function ToneAlert(
  {
    tone = "neutral",
    title,
    children,
    action,
    dismissible = false,
    onDismiss,
    locale: localeProp,
    className = "",
    style,
    ...rest
  },
  ref,
) {
  const isZh = useToneLocale(localeProp) === "zh";
  const [dismissed, setDismissed] = React.useState(false);

  const meta = ALERT_TONE_MAP[tone] ?? ALERT_TONE_MAP.neutral;
  const IconComp = meta.icon;
  const hasMultiBlock = Boolean(title && children);

  const handleDismiss = () => {
    setDismissed(true);
    onDismiss?.();
  };

  const alertNode = (
    <div
      ref={ref}
      role={tone === "destructive" ? "alert" : "status"}
      data-slot="alert"
      data-tone={tone}
      style={{ fontFamily: "var(--tone-font-sans)", ...style }}
      className={toneCn(
        "tone-alert-surface flex justify-between gap-3 px-3.5 py-2.5 text-[length:var(--tone-text-caption)]",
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
        <IconComp
          size={15}
          strokeWidth={TONE_ICON_STROKE}
          absoluteStrokeWidth
          className={toneCn("tone-control-row-leading shrink-0", meta.iconClass)}
        />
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

  if (!dismissible) return alertNode;

  return (
    <ToneCollapse open={!dismissed} unmountOnExit>
      {alertNode}
    </ToneCollapse>
  );
});

ToneAlert.displayName = "ToneAlert";

export const Alert = ToneAlert;
export type AlertTone = ToneAlertTone;
export type AlertProps = ToneAlertProps;
