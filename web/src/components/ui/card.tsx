"use client";
/* @tone-ui-primitive */

import * as React from "react";
import { toneCn } from "@/lib/tone-cn";
import { isImeComposing } from "@/lib/tone-runtime";

export type ToneCardVariant = "default" | "subtle";
export type ToneCardRadius = "md" | "lg";
export type ToneCardDensity = "compact" | "default" | "spacious";

export interface ToneCardProps extends React.HTMLAttributes<HTMLDivElement> {
  variant?: ToneCardVariant;
  /** Concentric outer radius step (`"lg"` 16px default, `"md"` 10px for compact cards). */
  radius?: ToneCardRadius;
  /** Controls `--tone-card-p` padding scale for all child card sections. */
  density?: ToneCardDensity;
  interactive?: boolean;
}

const CARD_DENSITY_PAD: Record<ToneCardDensity, string> = {
  compact: "14px",
  default: "var(--tone-card-p)",
  spacious: "24px",
};

export const ToneCard = React.forwardRef<HTMLDivElement, ToneCardProps>(function ToneCard(
  {
    variant = "default",
    radius = "lg",
    density,
    interactive = false,
    className = "",
    children,
    style,
    role,
    tabIndex,
    onClick,
    onKeyDown,
    ...props
  },
  ref,
) {
  const isSubtle = variant === "subtle";
  const radiusVar = radius === "md" ? "var(--tone-radius-md)" : "var(--tone-radius-lg)";

  const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    onKeyDown?.(e);
    if (e.defaultPrevented || !interactive || !onClick || e.target !== e.currentTarget) return;
    if (isImeComposing(e)) return;
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      onClick(e as unknown as React.MouseEvent<HTMLDivElement>);
    }
  };

  return (
    <div
      ref={ref}
      data-slot="card"
      data-variant={variant}
      data-radius={radius}
      data-density={density}
      data-interactive={interactive ? "true" : undefined}
      role={role ?? (interactive ? "button" : undefined)}
      tabIndex={tabIndex ?? (interactive ? 0 : undefined)}
      onClick={onClick}
      onKeyDown={handleKeyDown}
      style={
        {
          "--tone-card-radius": radiusVar,
          "--tone-parent-radius": radiusVar,
          "--tone-parent-pad": "4px",
          "--tone-radius-concentric": `max(calc(${radiusVar} - 4px), 2px)`,
          ...(density ? { "--tone-card-p": CARD_DENSITY_PAD[density] } : {}),
          ...style,
        } as React.CSSProperties
      }
      className={toneCn(
        "tone-card min-w-0 text-[var(--tone-ink)]",
        isSubtle && "tone-card-subtle",
        radius === "md" ? "rounded-[var(--tone-radius-md)]" : "rounded-[var(--tone-radius-lg)]",
        interactive && "tone-focus tone-hover-card tone-pressable tone-press-card cursor-pointer",
        className,
      )}
      {...props}
    >
      {children}
    </div>
  );
});

ToneCard.displayName = "ToneCard";

export const ToneCardHeader = React.forwardRef<
  HTMLDivElement,
  React.HTMLAttributes<HTMLDivElement>
>(function ToneCardHeader({ className = "", children, ...props }, ref) {
  return (
    <div
      ref={ref}
      data-slot="card-header"
      className={toneCn(
        "flex items-start justify-between gap-3 px-[var(--tone-card-p)] pt-[calc(var(--tone-card-p)*0.8)] pb-[calc(var(--tone-card-p)*0.45)]",
        className,
      )}
      {...props}
    >
      {children}
    </div>
  );
});

ToneCardHeader.displayName = "ToneCardHeader";

export interface ToneCardTitleProps extends React.HTMLAttributes<HTMLHeadingElement> {
  as?: "h2" | "h3" | "h4" | "div";
}

export const ToneCardTitle = React.forwardRef<HTMLHeadingElement, ToneCardTitleProps>(
  function ToneCardTitle({ as: Tag = "h3", className = "", children, ...props }, ref) {
    return (
      <Tag
        ref={ref as React.Ref<HTMLHeadingElement & HTMLDivElement>}
        data-slot="card-title"
        className={toneCn(
          "text-[length:var(--tone-text-base)] font-semibold tracking-[var(--tone-tracking-heading)] text-[var(--tone-ink)]",
          className,
        )}
        {...props}
      >
        {children}
      </Tag>
    );
  },
);

ToneCardTitle.displayName = "ToneCardTitle";

export const ToneCardDescription = React.forwardRef<
  HTMLParagraphElement,
  React.HTMLAttributes<HTMLParagraphElement>
>(function ToneCardDescription({ className = "", children, ...props }, ref) {
  return (
    <p
      ref={ref}
      data-slot="card-description"
      className={toneCn(
        "text-[length:var(--tone-text-caption)] leading-relaxed text-[var(--tone-ink-muted)]",
        className,
      )}
      {...props}
    >
      {children}
    </p>
  );
});

ToneCardDescription.displayName = "ToneCardDescription";

export const ToneCardAction = React.forwardRef<
  HTMLDivElement,
  React.HTMLAttributes<HTMLDivElement>
>(function ToneCardAction({ className = "", children, ...props }, ref) {
  return (
    <div
      ref={ref}
      data-slot="card-action"
      className={toneCn("flex shrink-0 items-center gap-1.5", className)}
      {...props}
    >
      {children}
    </div>
  );
});

ToneCardAction.displayName = "ToneCardAction";

export const ToneCardContent = React.forwardRef<
  HTMLDivElement,
  React.HTMLAttributes<HTMLDivElement>
>(function ToneCardContent({ className = "", children, ...props }, ref) {
  return (
    <div
      ref={ref}
      data-slot="card-content"
      className={toneCn("px-[var(--tone-card-p)] pb-[calc(var(--tone-card-p)*0.85)]", className)}
      {...props}
    >
      {children}
    </div>
  );
});

ToneCardContent.displayName = "ToneCardContent";

export interface ToneCardFooterProps extends React.HTMLAttributes<HTMLDivElement> {
  bordered?: boolean;
}

export const ToneCardFooter = React.forwardRef<HTMLDivElement, ToneCardFooterProps>(
  function ToneCardFooter({ bordered = true, className = "", children, ...props }, ref) {
    return (
      <div
        ref={ref}
        data-slot="card-footer"
        className={toneCn(
          "flex flex-wrap items-center justify-between gap-2 px-[var(--tone-card-p)] py-[calc(var(--tone-card-p)*0.6)]",
          bordered && "border-t border-[var(--tone-border)]",
          className,
        )}
        {...props}
      >
        {children}
      </div>
    );
  },
);

ToneCardFooter.displayName = "ToneCardFooter";

export const Card = ToneCard;
export const CardHeader = ToneCardHeader;
export const CardTitle = ToneCardTitle;
export const CardDescription = ToneCardDescription;
export const CardAction = ToneCardAction;
export const CardContent = ToneCardContent;
export const CardFooter = ToneCardFooter;
export type CardVariant = ToneCardVariant;
export type CardRadius = ToneCardRadius;
export type CardDensity = ToneCardDensity;
export type CardProps = ToneCardProps;
export type CardTitleProps = ToneCardTitleProps;
export type CardFooterProps = ToneCardFooterProps;
