"use client";
/* @tone-ui-primitive */
import { Popover as BasePopover } from "@base-ui/react/popover";
import { X } from "lucide-react";
import * as React from "react";
import { toneCn } from "@/lib/tone-cn";
import type { ToneLocale } from "@/lib/tone-format";
import { TONE_ICON_STROKE } from "@/components/ui/icon-constants";
import { resolveBaseUiButtonTrigger, useModalStack, useToneBasePortal } from "@/lib/tone-portal";
import { ToneGlassSurfaceProvider, useToneLocale } from "@/lib/tone-runtime";
import { ToneButton } from "@/components/ui/button";

export function TonePopoverHeader({
  className = "",
  children,
  ...rest
}: React.HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      className={toneCn(
        "mb-2 flex items-center justify-between gap-2 border-b border-[var(--tone-border-subtle)] pb-2 text-[length:var(--tone-text-caption)] font-semibold text-[var(--tone-ink)]",
        className,
      )}
      {...rest}
    >
      {children}
    </div>
  );
}

export function TonePopoverBody({
  className = "",
  children,
  ...rest
}: React.HTMLAttributes<HTMLDivElement>) {
  return (
    <div className={toneCn("min-w-0", className)} {...rest}>
      {children}
    </div>
  );
}

export function TonePopoverFooter({
  className = "",
  children,
  ...rest
}: React.HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      className={toneCn(
        "mt-2.5 flex items-center justify-end gap-2 border-t border-[var(--tone-border-subtle)] pt-2",
        className,
      )}
      {...rest}
    >
      {children}
    </div>
  );
}

export function TonePopover({
  trigger,
  children,
  title,
  ariaLabel,
  showClose = false,
  arrow = false,
  modal = false,
  open: controlledOpen,
  defaultOpen = false,
  onOpenChange,
  side = "bottom",
  align = "start",
  sideOffset = 6,
  alignOffset = 0,
  locale: localeProp,
  className = "",
  wrapperClassName = "",
}: {
  trigger: React.ReactNode;
  children: React.ReactNode;
  title?: React.ReactNode;
  ariaLabel?: string;
  showClose?: boolean;
  arrow?: boolean;
  modal?: boolean;
  open?: boolean;
  defaultOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
  side?: "top" | "bottom" | "left" | "right";
  align?: "start" | "center" | "end";
  sideOffset?: number;
  alignOffset?: number;
  locale?: ToneLocale;
  className?: string;
  wrapperClassName?: string;
}) {
  const portal = useToneBasePortal();
  const locale = useToneLocale(localeProp);
  const isZh = locale === "zh" || locale === "zh-tw";
  const triggerSpec = resolveBaseUiButtonTrigger(trigger);
  const [uncontrolledOpen, setUncontrolledOpen] = React.useState(defaultOpen);
  const isControlled = controlledOpen !== undefined;
  const resolvedOpen = isControlled ? controlledOpen : uncontrolledOpen;
  const { zIndex } = useModalStack(resolvedOpen, undefined, "floating");

  return (
    <span className={toneCn("contents", wrapperClassName)}>
      <span ref={portal.probeRef} style={{ display: "none" }} aria-hidden="true" />
      <BasePopover.Root
        modal={modal}
        open={isControlled ? controlledOpen : undefined}
        defaultOpen={defaultOpen}
        onOpenChange={(next) => {
          if (!isControlled) setUncontrolledOpen(next);
          onOpenChange?.(next);
        }}
      >
        <BasePopover.Trigger render={triggerSpec.render} nativeButton={triggerSpec.nativeButton}>
          {triggerSpec.children}
        </BasePopover.Trigger>
        <BasePopover.Portal container={portal.container}>
          <div
            data-tone-portal-layer="true"
            {...portal.attrs}
            className={portal.className || undefined}
            style={{
              display: "contents",
              ...(portal.inlineVars as React.CSSProperties),
            }}
          >
            <BasePopover.Positioner
              side={side}
              align={align}
              sideOffset={sideOffset}
              alignOffset={alignOffset}
              collisionPadding={8}
              style={{ zIndex }}
            >
              <BasePopover.Popup
                aria-label={title ? undefined : (ariaLabel ?? (isZh ? "浮窗内容" : "Popover"))}
                data-tone-floating-popup="true"
                data-tone-glass-host=""
                data-tone-glass-surface="true"
                style={
                  {
                    fontFamily: "var(--tone-font-sans)",
                    "--tone-parent-radius": "var(--tone-radius-lg)",
                    "--tone-parent-pad": "6px",
                    "--tone-radius-concentric":
                      "min(var(--tone-radius-lg), max(calc(var(--tone-radius-lg) - 6px), var(--tone-radius-sm)))",
                  } as React.CSSProperties
                }
                className={toneCn(
                  "tone-glass-floating tone-popup-motion relative max-w-[calc(100vw-16px)] min-w-[220px] overflow-visible rounded-[var(--tone-radius-lg)] border p-4 text-[var(--tone-ink)] outline-none focus-visible:shadow-[var(--tone-shadow-focus)]",
                  className,
                )}
              >
                <div className="tone-scrollbar relative z-10 max-h-[min(420px,calc(100dvh-96px))] overflow-y-auto overscroll-contain">
                  <ToneGlassSurfaceProvider tier="floating">
                    {(title || showClose) && (
                      <div className="mb-2 flex items-center justify-between gap-2 border-b border-[var(--tone-border-subtle)] pb-2">
                        {title ? (
                          <BasePopover.Title className="truncate text-[length:var(--tone-text-caption)] font-semibold text-[var(--tone-ink)]">
                            {title}
                          </BasePopover.Title>
                        ) : (
                          <span />
                        )}
                        {showClose && (
                          <BasePopover.Close
                            aria-label={isZh ? "关闭浮窗" : "Close popover"}
                            render={
                              <ToneButton
                                variant="ghost"
                                size="icon-sm"
                                className="tone-overlay-close tone-touch-target shrink-0"
                              />
                            }
                          >
                            <X size={14} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                          </BasePopover.Close>
                        )}
                      </div>
                    )}
                    {children}
                  </ToneGlassSurfaceProvider>
                </div>
                {arrow && (
                  <BasePopover.Arrow
                    aria-hidden="true"
                    className="h-2 w-2 rotate-45 border-[var(--tone-border)] bg-[var(--tone-bg-popover)] data-[side=bottom]:top-[-5px] data-[side=bottom]:border-s data-[side=bottom]:border-t data-[side=left]:right-[-5px] data-[side=left]:border-e data-[side=left]:border-t data-[side=right]:left-[-5px] data-[side=right]:border-s data-[side=right]:border-b data-[side=top]:bottom-[-5px] data-[side=top]:border-e data-[side=top]:border-b"
                  />
                )}
              </BasePopover.Popup>
            </BasePopover.Positioner>
          </div>
        </BasePopover.Portal>
      </BasePopover.Root>
    </span>
  );
}

export const Popover = TonePopover;
export const PopoverHeader = TonePopoverHeader;
export const PopoverBody = TonePopoverBody;
export const PopoverFooter = TonePopoverFooter;
