"use client";
/* @tone-ui-primitive */

import { Toolbar as BaseToolbar } from "@base-ui/react/toolbar";
import { AnimatePresence, m as motion } from "motion/react";
import * as React from "react";
import { toneCn } from "@/lib/tone-cn";
import type { ToneLocale } from "@/lib/tone-format";
import {
  resolveToneTransition,
  TONE_DURATIONS,
  TONE_EASE_OUT,
  TONE_EXIT_TRANSITION,
  TONE_SPRING_TACTILE,
} from "@/lib/tone-motion";
import { useToneLocale, useToneMotionMode } from "@/lib/tone-runtime";

export interface ToneToolbarProps {
  orientation?: "horizontal" | "vertical";
  wrap?: boolean;
  disabled?: boolean;
  loopFocus?: boolean;
  ariaLabel?: string;
  "aria-label"?: string;
  locale?: ToneLocale;
  className?: string;
  style?: React.CSSProperties;
  children?: React.ReactNode;
}

/**
 * Keyboard-roving opaque paper action toolbar backed by `@base-ui/react/toolbar`,
 * pairing a clean card host with crisp active toggle surfaces (zero glass-on-glass).
 */
export const ToneToolbar = React.forwardRef<HTMLDivElement, ToneToolbarProps>(function ToneToolbar(
  {
    orientation = "horizontal",
    wrap = false,
    disabled = false,
    loopFocus = true,
    ariaLabel,
    "aria-label": ariaLabelAttr,
    locale: localeProp,
    className = "",
    style,
    children,
  },
  ref,
) {
  const locale = useToneLocale(localeProp);
  const isZh = locale === "zh" || locale === "zh-tw";
  const resolvedAriaLabel = ariaLabelAttr ?? ariaLabel ?? (isZh ? "工具栏" : "Toolbar");
  const isVertical = orientation === "vertical";

  return (
    <BaseToolbar.Root
      ref={ref}
      orientation={orientation}
      disabled={disabled}
      loopFocus={loopFocus}
      aria-label={resolvedAriaLabel}
      style={{ fontFamily: "var(--tone-font-sans)", ...style }}
      className={toneCn(
        "inline-flex max-w-full items-center gap-0.5 rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-card)] p-1 shadow-[var(--tone-shadow-xs)]",
        isVertical
          ? "flex-col items-stretch"
          : wrap
            ? "flex-row flex-wrap"
            : "tone-no-scrollbar flex-row overflow-x-auto",
        disabled && "opacity-50",
        className,
      )}
    >
      {children}
    </BaseToolbar.Root>
  );
});

ToneToolbar.displayName = "ToneToolbar";

export interface ToneToolbarButtonProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  active?: boolean;
  size?: "sm" | "md" | "icon";
}

export const ToneToolbarButton = React.forwardRef<HTMLButtonElement, ToneToolbarButtonProps>(
  function ToneToolbarButton(
    {
      active: activeProp,
      size = "sm",
      disabled = false,
      className = "",
      "aria-pressed": ariaPressedProp,
      children,
      ...rest
    },
    ref,
  ) {
    const active = Boolean(activeProp);
    const resolvedAriaPressed =
      ariaPressedProp !== undefined
        ? ariaPressedProp
        : activeProp !== undefined
          ? active
          : undefined;
    const motionMode = useToneMotionMode();
    const isNormal = motionMode === "normal";
    const [interacted, setInteracted] = React.useState(false);
    const prevActiveRef = React.useRef(active);
    React.useEffect(() => {
      if (active !== prevActiveRef.current) {
        setInteracted(true);
        prevActiveRef.current = active;
      }
    }, [active]);

    const sizeClass =
      size === "icon"
        ? "h-[calc(var(--tone-control-h-md)-8px)] w-[calc(var(--tone-control-h-md)-8px)] p-0 [@media(hover:none),(pointer:coarse)]:min-h-[44px] [@media(hover:none),(pointer:coarse)]:min-w-[44px]"
        : size === "md"
          ? "h-[calc(var(--tone-control-h-md)-8px)] px-3 text-[length:var(--tone-text-caption)] [@media(hover:none),(pointer:coarse)]:min-h-[44px]"
          : "h-[calc(var(--tone-control-h-sm)-8px)] px-2.5 text-[length:var(--tone-text-sm)] [@media(hover:none),(pointer:coarse)]:min-h-[44px]";

    return (
      <BaseToolbar.Button
        ref={ref}
        disabled={disabled}
        aria-pressed={resolvedAriaPressed}
        data-active={active ? "true" : undefined}
        className={toneCn(
          "tone-pressable tone-focus tone-touch-target relative inline-flex shrink-0 items-center justify-center gap-1.5 rounded-[var(--tone-radius-sm)] bg-transparent font-medium whitespace-nowrap select-none",
          size === "icon" && "tone-press-icon",
          active
            ? "text-[var(--tone-ink)]"
            : "text-[var(--tone-ink-secondary)] hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-ink)]",
          disabled ? "cursor-not-allowed opacity-45" : "cursor-pointer",
          sizeClass,
          className,
        )}
        {...rest}
      >
        <AnimatePresence initial={false}>
          {active && (
            <motion.span
              key="tone-toolbar-active"
              aria-hidden="true"
              initial={
                isNormal
                  ? { opacity: 0, scale: 0.84 }
                  : motionMode === "reduced"
                    ? { opacity: 0 }
                    : false
              }
              animate={isNormal ? { opacity: 1, scale: 1 } : { opacity: 1 }}
              exit={
                isNormal
                  ? {
                      opacity: 0,
                      scale: 0.88,
                      transition: TONE_EXIT_TRANSITION,
                    }
                  : motionMode === "reduced"
                    ? {
                        opacity: 0,
                        transition: resolveToneTransition(TONE_EXIT_TRANSITION, motionMode),
                      }
                    : { opacity: 0, transition: { duration: 0 } }
              }
              transition={resolveToneTransition(TONE_SPRING_TACTILE, motionMode)}
              className="pointer-events-none absolute inset-0 rounded-[var(--tone-radius-sm)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] shadow-[var(--tone-shadow-xs)]"
            />
          )}
        </AnimatePresence>
        <motion.span
          animate={
            !isNormal || !interacted
              ? { scale: 1 }
              : active
                ? { scale: [0.91, 1.05, 1] }
                : { scale: [1.02, 0.97, 1] }
          }
          transition={resolveToneTransition(
            { duration: TONE_DURATIONS.surface, ease: TONE_EASE_OUT },
            motionMode,
          )}
          className="relative z-10 inline-flex items-center justify-center gap-1.5"
        >
          {children}
        </motion.span>
      </BaseToolbar.Button>
    );
  },
);

ToneToolbarButton.displayName = "ToneToolbarButton";

export interface ToneToolbarGroupProps extends React.HTMLAttributes<HTMLDivElement> {
  disabled?: boolean;
}

export const ToneToolbarGroup = React.forwardRef<HTMLDivElement, ToneToolbarGroupProps>(
  function ToneToolbarGroup({ disabled = false, className = "", children, ...rest }, ref) {
    return (
      <BaseToolbar.Group
        ref={ref}
        disabled={disabled}
        className={toneCn("inline-flex items-center gap-0.5", className)}
        {...rest}
      >
        {children}
      </BaseToolbar.Group>
    );
  },
);

ToneToolbarGroup.displayName = "ToneToolbarGroup";

export const ToneToolbarSeparator = React.forwardRef<
  HTMLDivElement,
  { orientation?: "horizontal" | "vertical"; className?: string }
>(function ToneToolbarSeparator({ orientation = "vertical", className = "" }, ref) {
  return (
    <BaseToolbar.Separator
      ref={ref}
      orientation={orientation}
      className={toneCn(
        "shrink-0 bg-[var(--tone-border)]",
        orientation === "vertical" ? "mx-1 h-4 w-px" : "my-1 h-px w-full",
        className,
      )}
    />
  );
});

ToneToolbarSeparator.displayName = "ToneToolbarSeparator";

export const ToneToolbarLink = React.forwardRef<
  HTMLAnchorElement,
  React.AnchorHTMLAttributes<HTMLAnchorElement>
>(function ToneToolbarLink({ className = "", children, ...rest }, ref) {
  return (
    <BaseToolbar.Link
      ref={ref}
      className={toneCn(
        "tone-focus tone-touch-target inline-flex h-[calc(var(--tone-control-h-sm)-8px)] shrink-0 items-center gap-1.5 rounded-[var(--tone-radius-sm)] px-2.5 text-[length:var(--tone-text-sm)] font-medium whitespace-nowrap text-[var(--tone-ink-secondary)] transition-colors duration-[var(--tone-dur-micro)] ease-[var(--tone-ease-out)] hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-ink)] [@media(hover:none),(pointer:coarse)]:min-h-[44px]",
        className,
      )}
      {...rest}
    >
      {children}
    </BaseToolbar.Link>
  );
});

ToneToolbarLink.displayName = "ToneToolbarLink";

export const Toolbar = ToneToolbar;
export const ToolbarButton = ToneToolbarButton;
export const ToolbarGroup = ToneToolbarGroup;
export const ToolbarSeparator = ToneToolbarSeparator;
export const ToolbarLink = ToneToolbarLink;
export type ToolbarProps = ToneToolbarProps;
