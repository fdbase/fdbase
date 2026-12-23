"use client";
/* @tone-ui-primitive */

import { AlertCircle, AlertTriangle, CheckCircle2, ChevronDown, Cpu, Info, X } from "lucide-react";
import * as React from "react";
import { toneCn } from "@/lib/tone-cn";
import { isToneZhLocale, type ToneLocale } from "@/lib/tone-format";
import { TONE_ICON_STROKE, ToneIcon } from "@/components/ui/icons";
import { triggerToneHaptic, useToneLocale } from "@/lib/tone-runtime";
import { ToneButton } from "@/components/ui/button";
import { ToneCollapse } from "@/components/ui/presence";

/** Semantic callout tone (`"destructive"` canonical; `"danger"` kept as backward-compatible alias). */
export type ToneCalloutTone =
  | "neutral"
  | "info"
  | "success"
  | "warning"
  | "destructive"
  | "danger"
  | "ai";
type ResolvedCalloutTone = Exclude<ToneCalloutTone, "danger">;
export type ToneCalloutVariant = ToneCalloutTone;

export interface ToneCalloutProps extends Omit<React.HTMLAttributes<HTMLDivElement>, "title"> {
  /** Semantic tone aligned 1:1 with `ToneAlert` (default `"neutral"`). */
  tone?: ToneCalloutTone;
  /** Alias for `tone` accepting the same canonical semantics. */
  variant?: ToneCalloutTone;
  /** Optional heading; defaults to localized tone label. Pass `null` to hide heading row. */
  title?: React.ReactNode | null;
  /** Custom leading icon (defaults to optical 1.5px `ToneIcon` per semantic tone). */
  icon?: React.ReactNode;
  /** Optional trailing action slot on the header row. */
  action?: React.ReactNode;
  /** Optional citation attribution rendered beneath callout body. */
  cite?: React.ReactNode;
  /** Allow dismissing the callout with smooth collapse. */
  dismissible?: boolean;
  onDismiss?: () => void;
  /** Enable zero-reflow collapsible disclosure via `ToneCollapse` (default `false`). */
  collapsible?: boolean;
  /** Controlled open state when `collapsible` is `true`. */
  open?: boolean;
  /** Uncontrolled initial open state when `collapsible` is `true` (default `true`). */
  defaultOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
  locale?: ToneLocale;
  children?: React.ReactNode;
}

interface CalloutToneMeta {
  icon: React.ComponentType<{
    size?: number;
    strokeWidth?: number;
    absoluteStrokeWidth?: boolean;
    className?: string;
  }>;
  iconClass: string;
  titleClass: string;
  zhLabel: string;
  enLabel: string;
}

const CALLOUT_TONE_MAP: Record<ResolvedCalloutTone, CalloutToneMeta> = {
  neutral: {
    icon: Info,
    iconClass: "text-[var(--tone-ink-muted)]",
    titleClass: "text-[var(--tone-ink)]",
    zhLabel: "备注",
    enLabel: "Note",
  },
  info: {
    icon: Info,
    iconClass: "text-[var(--tone-ink-secondary)]",
    titleClass: "text-[var(--tone-ink)]",
    zhLabel: "信息",
    enLabel: "Info",
  },
  success: {
    icon: CheckCircle2,
    iconClass: "text-[var(--tone-ink-secondary)]",
    titleClass: "text-[var(--tone-ink)]",
    zhLabel: "提示",
    enLabel: "Tip",
  },
  warning: {
    icon: AlertTriangle,
    iconClass: "text-[var(--tone-warning)]",
    titleClass: "text-[var(--tone-ink)]",
    zhLabel: "警告",
    enLabel: "Warning",
  },
  destructive: {
    icon: AlertCircle,
    iconClass: "text-[var(--tone-danger)]",
    titleClass: "text-[var(--tone-danger-ink)]",
    zhLabel: "严重",
    enLabel: "Critical",
  },
  ai: {
    icon: Cpu,
    iconClass: "text-[var(--tone-ink-secondary)]",
    titleClass: "text-[var(--tone-ink)]",
    zhLabel: "智能建议",
    enLabel: "AI Note",
  },
};

/**
 * Unified inline notice & knowledge-base callout sharing `.tone-alert-surface`
 * (calm architectural neutral paper + 1px border + 1.5px semantic icon, zero left stripe),
 * flex-aligned body (no brittle `ps-[23px]` magic offset), optional `dismissible`, and `ToneCollapse`.
 */
export const ToneCallout = React.forwardRef<HTMLDivElement, ToneCalloutProps>(function ToneCallout(
  {
    tone,
    variant,
    title,
    icon,
    action,
    cite,
    dismissible = false,
    onDismiss,
    collapsible = false,
    open: controlledOpen,
    defaultOpen = true,
    onOpenChange,
    locale: localeProp,
    className = "",
    style,
    children,
    ...rest
  },
  ref,
) {
  const isZh = isToneZhLocale(useToneLocale(localeProp));
  const contentId = React.useId();

  const isControlled = controlledOpen !== undefined;
  const [uncontrolledOpen, setUncontrolledOpen] = React.useState(defaultOpen);
  const [dismissed, setDismissed] = React.useState(false);
  const isOpen = collapsible ? (isControlled ? controlledOpen : uncontrolledOpen) : true;

  const rawTone = tone ?? variant ?? "neutral";
  const resolvedTone: ResolvedCalloutTone = rawTone === "danger" ? "destructive" : rawTone;
  const meta = CALLOUT_TONE_MAP[resolvedTone] ?? CALLOUT_TONE_MAP.neutral;
  const resolvedTitle =
    title === null ? null : title !== undefined ? title : isZh ? meta.zhLabel : meta.enLabel;

  const toggleOpen = () => {
    if (!collapsible) return;
    const next = !isOpen;
    triggerToneHaptic("selection");
    if (!isControlled) setUncontrolledOpen(next);
    onOpenChange?.(next);
  };

  const handleDismiss = () => {
    setDismissed(true);
    onDismiss?.();
  };

  const leadingIcon =
    icon !== undefined ? (
      <span
        className={toneCn("tone-control-row-leading inline-flex shrink-0", meta.iconClass)}
        aria-hidden="true"
      >
        {icon}
      </span>
    ) : (
      <ToneIcon
        icon={meta.icon}
        size={15}
        strokeWidth={TONE_ICON_STROKE}
        className={toneCn("tone-control-row-leading shrink-0", meta.iconClass)}
      />
    );

  const bodyNode = (
    <div className="text-[length:var(--tone-text-caption)] leading-[var(--tone-leading-relaxed)] text-[var(--tone-ink-secondary)]">
      {children}
      {cite && (
        <footer className="mt-2 text-[length:var(--tone-text-sm)] font-medium text-[var(--tone-ink-muted)] not-italic">
          — {cite}
        </footer>
      )}
    </div>
  );

  const dismissBtn = dismissible ? (
    <ToneButton
      variant="ghost"
      size="icon-sm"
      onClick={handleDismiss}
      aria-label={isZh ? "关闭标注" : "Dismiss callout"}
      className="tone-overlay-close tone-touch-target"
    >
      <X size={14} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
    </ToneButton>
  ) : null;

  const calloutNode = (
    <div
      ref={ref}
      role={resolvedTone === "destructive" ? "alert" : "note"}
      data-slot="callout"
      data-tone={resolvedTone}
      style={{ fontFamily: "var(--tone-font-sans)", ...style }}
      className={toneCn(
        "tone-alert-surface relative px-3.5 py-2.5 text-[length:var(--tone-text-caption)]",
        className,
      )}
      {...rest}
    >
      {resolvedTitle !== null ? (
        <div className="flex items-start gap-2.5">
          <div className="pt-[2px]">{leadingIcon}</div>
          <div className="min-w-0 flex-1">
            <div className="flex items-center justify-between gap-2">
              {collapsible ? (
                <button
                  type="button"
                  data-slot="callout-trigger"
                  aria-expanded={isOpen}
                  aria-controls={contentId}
                  onClick={toggleOpen}
                  className="tone-focus tone-touch-target -mx-1 -my-0.5 flex min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-[var(--tone-radius-sm)] px-1 py-0.5 text-start"
                >
                  <span
                    className={toneCn(
                      "min-w-0 flex-1 text-[length:var(--tone-text-caption)] font-semibold tracking-[var(--tone-tracking-heading)]",
                      meta.titleClass,
                    )}
                  >
                    {resolvedTitle}
                  </span>
                  <ChevronDown
                    size={14}
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                    className={toneCn(
                      "shrink-0 text-[var(--tone-ink-muted)] transition-transform duration-[var(--tone-dur-control)] ease-[var(--tone-ease-out)]",
                      isOpen && "rotate-180",
                    )}
                  />
                </button>
              ) : (
                <div
                  className={toneCn(
                    "min-w-0 flex-1 text-[length:var(--tone-text-caption)] font-semibold tracking-[var(--tone-tracking-heading)]",
                    meta.titleClass,
                  )}
                >
                  {resolvedTitle}
                </div>
              )}
              {(action || dismissBtn) && (
                <div className="flex shrink-0 items-center gap-1">
                  {action}
                  {dismissBtn}
                </div>
              )}
            </div>

            {children !== undefined && children !== null && (
              <ToneCollapse id={contentId} open={isOpen}>
                <div className="pt-1.5">{bodyNode}</div>
              </ToneCollapse>
            )}
          </div>
        </div>
      ) : (
        <div
          data-multiline="true"
          style={{ "--tone-control-size": "15px" } as React.CSSProperties}
          className="tone-control-row flex w-full"
        >
          {leadingIcon}
          <div className="tone-control-row-body min-w-0 flex-1">{bodyNode}</div>
          {(action || dismissBtn) && (
            <div className="flex shrink-0 items-center gap-1">
              {action}
              {dismissBtn}
            </div>
          )}
        </div>
      )}
    </div>
  );

  if (!dismissible) return calloutNode;

  return (
    <ToneCollapse open={!dismissed} unmountOnExit>
      {calloutNode}
    </ToneCollapse>
  );
});

ToneCallout.displayName = "ToneCallout";

export const Callout = ToneCallout;
export type CalloutTone = ToneCalloutTone;
export type CalloutVariant = ToneCalloutVariant;
export type CalloutProps = ToneCalloutProps;
