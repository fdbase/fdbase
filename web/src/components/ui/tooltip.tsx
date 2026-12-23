"use client";
/* @tone-ui-primitive */

import { Tooltip as BaseTooltip } from "@base-ui/react/tooltip";
import * as React from "react";
import { toneCn } from "@/lib/tone-cn";
import { useModalStack, useToneBasePortal } from "@/lib/tone-portal";
import { ToneGlassSurfaceProvider } from "@/lib/tone-runtime";
import { ToneKbd } from "@/components/ui/kbd";

function resolveTooltipBaseZ(): number {
  if (typeof window === "undefined" || typeof document === "undefined") return 80;
  const raw = window
    .getComputedStyle(document.documentElement)
    .getPropertyValue("--tone-z-tooltip")
    .trim();
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) ? parsed : 80;
}

export function ToneTooltipProvider({
  delay = 280,
  closeDelay = 80,
  timeout = 400,
  children,
}: {
  delay?: number;
  closeDelay?: number;
  timeout?: number;
  children: React.ReactNode;
}) {
  return (
    <BaseTooltip.Provider delay={delay} closeDelay={closeDelay} timeout={timeout}>
      {children}
    </BaseTooltip.Provider>
  );
}

export function ToneTooltip({
  content,
  shortcut,
  side = "top",
  align = "center",
  sideOffset = 6,
  delay,
  closeDelay,
  open: controlledOpen,
  defaultOpen = false,
  onOpenChange,
  variant = "default",
  arrow = false,
  disabled = false,
  className = "",
  children,
}: {
  content: React.ReactNode;
  shortcut?: string;
  side?: "top" | "bottom" | "left" | "right";
  align?: "start" | "center" | "end";
  sideOffset?: number;
  delay?: number;
  closeDelay?: number;
  open?: boolean;
  defaultOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
  variant?: "default" | "inverted";
  arrow?: boolean;
  disabled?: boolean;
  className?: string;
  children: React.ReactNode;
}) {
  const portal = useToneBasePortal();
  const triggerEl = React.isValidElement(children) ? children : null;
  const [uncontrolledOpen, setUncontrolledOpen] = React.useState(defaultOpen);
  const isControlled = controlledOpen !== undefined;
  const rawOpen = isControlled ? controlledOpen : uncontrolledOpen;
  const isSuppressed = disabled || content === null || content === undefined || content === "";
  const effectiveOpen = isSuppressed ? false : rawOpen;
  const { zIndex: stackZ } = useModalStack(effectiveOpen, undefined, "floating");
  const tooltipZ = effectiveOpen ? Math.max(stackZ, resolveTooltipBaseZ()) : resolveTooltipBaseZ();

  return (
    <span className="contents">
      <span ref={portal.probeRef} style={{ display: "none" }} aria-hidden="true" />
      <BaseTooltip.Root
        disabled={isSuppressed}
        open={effectiveOpen}
        onOpenChange={(next) => {
          const resolved = isSuppressed ? false : next;
          if (!isControlled) setUncontrolledOpen(resolved);
          onOpenChange?.(resolved);
        }}
      >
        {triggerEl ? (
          <BaseTooltip.Trigger delay={delay} closeDelay={closeDelay} render={triggerEl} />
        ) : (
          <BaseTooltip.Trigger
            delay={delay}
            closeDelay={closeDelay}
            render={<span className="inline-flex" />}
          >
            {children}
          </BaseTooltip.Trigger>
        )}
        {!isSuppressed && (
          <BaseTooltip.Portal container={portal.container}>
            <div
              data-tone-portal-layer="true"
              {...portal.attrs}
              className={portal.className || undefined}
              style={{
                display: "contents",
                ...(portal.inlineVars as React.CSSProperties),
              }}
            >
              <BaseTooltip.Positioner
                side={side}
                align={align}
                sideOffset={sideOffset}
                collisionPadding={8}
                style={{ zIndex: tooltipZ }}
              >
                <BaseTooltip.Popup
                  data-tone-floating-popup="true"
                  data-tone-glass-host=""
                  data-tone-glass-surface="true"
                  style={{ fontFamily: "var(--tone-font-sans)" }}
                  className={toneCn(
                    "tone-popup-motion relative inline-flex w-max max-w-[min(280px,calc(100vw-24px))] items-center gap-1.5 rounded-[var(--tone-radius-md)] border px-2.5 py-1 text-[length:var(--tone-text-sm)] leading-snug font-medium outline-none focus-visible:shadow-[var(--tone-shadow-focus)]",
                    variant === "inverted"
                      ? "border-transparent bg-[var(--tone-primary)] text-[var(--tone-ink-on-primary)] shadow-[var(--tone-shadow-popover)]"
                      : "tone-glass-floating text-[var(--tone-ink)]",
                    className,
                  )}
                >
                  <ToneGlassSurfaceProvider tier="floating">
                    <span className="min-w-0 break-words">{content}</span>
                    {shortcut && <ToneKbd className="shrink-0">{shortcut}</ToneKbd>}
                    {arrow && (
                      <BaseTooltip.Arrow
                        aria-hidden="true"
                        className={toneCn(
                          "data-[side=bottom]:top-[-5px] data-[side=left]:right-[-5px] data-[side=right]:left-[-5px] data-[side=top]:bottom-[-5px]",
                          "h-2 w-2 rotate-45",
                          variant === "inverted"
                            ? "bg-[var(--tone-primary)]"
                            : "border-[var(--tone-border)] bg-[var(--tone-bg-popover)] data-[side=bottom]:border-s data-[side=bottom]:border-t data-[side=left]:border-e data-[side=left]:border-t data-[side=right]:border-b data-[side=right]:border-s data-[side=top]:border-b data-[side=top]:border-e",
                        )}
                      />
                    )}
                  </ToneGlassSurfaceProvider>
                </BaseTooltip.Popup>
              </BaseTooltip.Positioner>
            </div>
          </BaseTooltip.Portal>
        )}
      </BaseTooltip.Root>
    </span>
  );
}

export const TooltipProvider = ToneTooltipProvider;
export const Tooltip = ToneTooltip;
