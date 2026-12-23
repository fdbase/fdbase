"use client";
/* @tone-ui-primitive */
import { ContextMenu as BaseContextMenu } from "@base-ui/react/context-menu";
import * as React from "react";
import { toneCn } from "@/lib/tone-cn";
import type { ToneLocale } from "@/lib/tone-format";
import { toneMenuPopupConcentricStyle, useModalStack, useToneBasePortal } from "@/lib/tone-portal";
import {
  ToneGlassSurfaceProvider,
  triggerToneHaptic,
  useToneIsMobile,
  useToneLocale,
} from "@/lib/tone-runtime";
import {
  renderToneBaseMenuItems,
  renderToneMobileMenuSheetItems,
  type ToneDropdownMenuItem,
} from "@/components/ui/dropdown-menu";
import { ToneSheet } from "@/components/ui/sheet";

/**
 * 10. ToneContextMenu — Right-click cursor-anchored menu backed by `@base-ui/react/context-menu`,
 * with safe-triangle submenus, keyboard typeahead, roving tabindex, viewport clamping,
 * and automatic mobile long-press / contextmenu bottom `ToneSheet` action sheet fallback.
 */
export function ToneContextMenu({
  items,
  children,
  open: controlledOpen,
  onOpenChange,
  disabled = false,
  mobileSheet = true,
  mobileTitle,
  forceMobileSheet = false,
  locale: localeProp,
  className = "",
}: {
  items: ReadonlyArray<ToneDropdownMenuItem>;
  children: React.ReactNode;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  disabled?: boolean;
  mobileSheet?: boolean;
  mobileTitle?: string;
  forceMobileSheet?: boolean;
  locale?: ToneLocale;
  className?: string;
}) {
  const portal = useToneBasePortal();
  const isMobile = useToneIsMobile();
  const locale = useToneLocale(localeProp);
  const isZh = locale === "zh" || locale === "zh-tw";
  const useSheet = forceMobileSheet || (mobileSheet && isMobile);
  const isControlled = controlledOpen !== undefined;
  const [uncontrolledOpen, setUncontrolledOpen] = React.useState(false);
  const resolvedOpen = disabled ? false : isControlled ? controlledOpen : uncontrolledOpen;
  const setOpen = React.useCallback(
    (next: boolean) => {
      if (disabled && next) return;
      if (!isControlled) setUncontrolledOpen(next);
      onOpenChange?.(next);
    },
    [disabled, isControlled, onOpenChange],
  );
  const { zIndex } = useModalStack(resolvedOpen && !useSheet, undefined, "floating");
  const longPressTimerRef = React.useRef<number | null>(null);

  const clearLongPress = React.useCallback(() => {
    if (longPressTimerRef.current !== null && typeof window !== "undefined") {
      window.clearTimeout(longPressTimerRef.current);
      longPressTimerRef.current = null;
    }
  }, []);

  React.useEffect(() => clearLongPress, [clearLongPress]);

  if (useSheet) {
    return (
      <>
        <div
          onContextMenu={(e) => {
            if (disabled) return;
            e.preventDefault();
            triggerToneHaptic("impact-light");
            setOpen(true);
          }}
          onTouchStart={() => {
            if (disabled) return;
            clearLongPress();
            if (typeof window !== "undefined") {
              longPressTimerRef.current = window.setTimeout(() => {
                triggerToneHaptic("impact-medium");
                setOpen(true);
              }, 420);
            }
          }}
          onTouchMove={clearLongPress}
          onTouchEnd={clearLongPress}
          onTouchCancel={clearLongPress}
          className={toneCn("relative select-none [-webkit-touch-callout:none]", className)}
        >
          {children}
        </div>
        <ToneSheet
          side="bottom"
          open={resolvedOpen}
          onClose={() => setOpen(false)}
          title={mobileTitle}
          locale={locale}
        >
          {renderToneMobileMenuSheetItems(items, () => setOpen(false), isZh)}
        </ToneSheet>
      </>
    );
  }

  return (
    <BaseContextMenu.Root
      disabled={disabled}
      open={isControlled ? resolvedOpen : undefined}
      onOpenChange={(next) => setOpen(next)}
    >
      <span ref={portal.probeRef} style={{ display: "none" }} aria-hidden="true" />
      <BaseContextMenu.Trigger className={toneCn("relative", className)}>
        {children}
      </BaseContextMenu.Trigger>
      <BaseContextMenu.Portal container={portal.container}>
        <div
          data-tone-portal-layer="true"
          {...portal.attrs}
          className={portal.className || undefined}
          style={{
            display: "contents",
            ...(portal.inlineVars as React.CSSProperties),
          }}
        >
          <BaseContextMenu.Positioner collisionPadding={8} style={{ zIndex }}>
            <BaseContextMenu.Popup
              data-tone-floating-popup="true"
              data-tone-glass-host=""
              data-tone-glass-surface="true"
              style={toneMenuPopupConcentricStyle}
              className="tone-glass-floating tone-popup-motion relative max-w-[calc(100vw-16px)] min-w-[192px] overflow-visible rounded-[var(--tone-radius-lg)] border p-1.5 outline-none focus-visible:shadow-[var(--tone-shadow-focus)]"
            >
              <div className="tone-scrollbar relative z-10 max-h-[min(360px,calc(100dvh-96px))] overflow-y-auto overscroll-contain">
                <ToneGlassSurfaceProvider tier="floating">
                  {renderToneBaseMenuItems(items, portal, zIndex)}
                </ToneGlassSurfaceProvider>
              </div>
            </BaseContextMenu.Popup>
          </BaseContextMenu.Positioner>
        </div>
      </BaseContextMenu.Portal>
    </BaseContextMenu.Root>
  );
}

export const ContextMenu = ToneContextMenu;
