"use client";
/* @tone-ui-primitive */

import { PreviewCard as BasePreviewCard } from "@base-ui/react/preview-card";
import * as React from "react";
import { toneCn } from "@/lib/tone-cn";
import { useModalStack, useToneBasePortal } from "@/lib/tone-portal";
import { ToneGlassSurfaceProvider } from "@/lib/tone-runtime";

/**
 * 9. ToneHoverCard — Rich hover preview card backed by `@base-ui/react/preview-card`.
 */
export function ToneHoverCard({
  trigger,
  children,
  side = "bottom",
  align = "start",
  sideOffset = 6,
  alignOffset = 0,
  delay = 160,
  closeDelay = 140,
  open,
  defaultOpen = false,
  onOpenChange,
  className = "",
}: {
  trigger: React.ReactNode;
  children: React.ReactNode;
  side?: "top" | "bottom" | "left" | "right";
  align?: "start" | "center" | "end";
  sideOffset?: number;
  alignOffset?: number;
  delay?: number;
  closeDelay?: number;
  open?: boolean;
  defaultOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
  className?: string;
}) {
  const portal = useToneBasePortal();
  const triggerEl = React.isValidElement(trigger) ? trigger : null;
  const [uncontrolledOpen, setUncontrolledOpen] = React.useState(defaultOpen);
  const isControlled = open !== undefined;
  const resolvedOpen = isControlled ? open : uncontrolledOpen;
  const { zIndex } = useModalStack(resolvedOpen, undefined, "floating");

  return (
    <span className="contents">
      <span ref={portal.probeRef} style={{ display: "none" }} aria-hidden="true" />
      <BasePreviewCard.Root
        open={isControlled ? open : undefined}
        defaultOpen={defaultOpen}
        onOpenChange={(next) => {
          if (!isControlled) setUncontrolledOpen(next);
          onOpenChange?.(next);
        }}
      >
        {triggerEl ? (
          <BasePreviewCard.Trigger delay={delay} closeDelay={closeDelay} render={triggerEl} />
        ) : (
          <BasePreviewCard.Trigger
            delay={delay}
            closeDelay={closeDelay}
            render={<span className="inline-flex" />}
          >
            {trigger}
          </BasePreviewCard.Trigger>
        )}
        <BasePreviewCard.Portal container={portal.container}>
          <div
            data-tone-portal-layer="true"
            {...portal.attrs}
            className={portal.className || undefined}
            style={{
              display: "contents",
              ...(portal.inlineVars as React.CSSProperties),
            }}
          >
            <BasePreviewCard.Positioner
              side={side}
              align={align}
              sideOffset={sideOffset}
              alignOffset={alignOffset}
              collisionPadding={8}
              style={{ zIndex }}
            >
              <BasePreviewCard.Popup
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
                  "tone-glass-floating tone-popup-motion relative w-64 max-w-[calc(100vw-16px)] overflow-visible rounded-[var(--tone-radius-lg)] border p-4 text-[var(--tone-ink)] outline-none focus-visible:shadow-[var(--tone-shadow-focus)]",
                  className,
                )}
              >
                <div className="tone-scrollbar relative z-10 max-h-[min(360px,calc(100dvh-96px))] overflow-y-auto overscroll-contain">
                  <ToneGlassSurfaceProvider tier="floating">{children}</ToneGlassSurfaceProvider>
                </div>
              </BasePreviewCard.Popup>
            </BasePreviewCard.Positioner>
          </div>
        </BasePreviewCard.Portal>
      </BasePreviewCard.Root>
    </span>
  );
}

export const HoverCard = ToneHoverCard;
