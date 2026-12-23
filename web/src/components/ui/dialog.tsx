"use client";
/* @tone-ui-primitive */
import { AlertDialog } from "@base-ui/react/alert-dialog";
import { Dialog as BaseDialog } from "@base-ui/react/dialog";
import { X } from "lucide-react";
import * as React from "react";
import { toneCn } from "@/lib/tone-cn";
import type { ToneLocale } from "@/lib/tone-format";
import { TONE_ICON_STROKE } from "@/components/ui/icon-constants";
import { TonePortal, useModalStack, useToneBasePortal } from "@/lib/tone-portal";
import { ToneGlassSurfaceProvider, useToneIsMobile, useToneLocale } from "@/lib/tone-runtime";
import { useToneVisualViewport } from "@/lib/tone-visual-viewport";
import { ToneButton, type ToneButtonProps } from "@/components/ui/button";
import { ToneSheet } from "@/components/ui/sheet";

export type ToneDialogMaxWidth = "sm" | "md" | "lg" | "xl" | "2xl" | "full";
export type ToneDialogActionTone =
  | "primary"
  | "secondary"
  | "ghost"
  | "destructive"
  | "link"
  | "accent";

export interface ToneDialogActionProps extends Omit<ToneButtonProps, "variant"> {
  /** Semantic dialog action variant delegated directly to `ToneButton` (default `"secondary"`). */
  tone?: ToneDialogActionTone;
  /** Explicit `ToneButton` variant alias (takes precedence over `tone`). */
  variant?: ToneDialogActionTone;
}

/**
 * Thin semantic dialog action wrapper delegating directly to `ToneButton` so `ToneDialog`
 * and `ToneConfirmDialog` share identical button proportions, density tokens, and polarity.
 */
export const ToneDialogAction = React.forwardRef<HTMLButtonElement, ToneDialogActionProps>(
  function ToneDialogAction({ tone, variant, size = "md", className = "", ...rest }, ref) {
    const resolvedVariant: ToneDialogActionTone = variant ?? tone ?? "secondary";
    return (
      <ToneButton
        ref={ref}
        variant={resolvedVariant}
        size={size}
        className={toneCn("min-w-[84px] flex-1 sm:flex-initial", className)}
        {...rest}
      />
    );
  },
);

ToneDialogAction.displayName = "ToneDialogAction";

export interface ToneDialogProps {
  open: boolean;
  onClose?: () => void;
  onOpenChange?: (open: boolean) => void;
  title?: string;
  description?: string;
  children?: React.ReactNode;
  footer?: React.ReactNode;
  maxWidth?: ToneDialogMaxWidth;
  showCloseButton?: boolean;
  /** Automatically morph into a bottom `ToneSheet` on mobile `< 768px` viewports. */
  mobileSheet?: boolean;
  forceMobileSheet?: boolean;
  role?: "dialog" | "alertdialog";
  closeOnBackdropClick?: boolean;
  closeOnEscape?: boolean;
  closeDisabled?: boolean;
  initialFocus?: () => HTMLElement | null;
  finalFocus?: React.RefObject<HTMLElement | null>;
  ariaLabel?: string;
  "aria-label"?: string;
  ariaDescribedby?: string;
  "aria-describedby"?: string;
  headerClassName?: string;
  bodyClassName?: string;
  footerClassName?: string;
  locale?: ToneLocale;
  className?: string;
}

export function ToneDialogHeader({
  className = "",
  children,
  ...rest
}: React.HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      className={toneCn(
        "flex items-start justify-between gap-3 px-4 pt-4 pb-2 sm:px-6 sm:pt-6",
        className,
      )}
      {...rest}
    >
      {children}
    </div>
  );
}

export function ToneDialogBody({
  className = "",
  children,
  ...rest
}: React.HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      data-tone-dialog-body=""
      className={toneCn(
        "tone-scrollbar max-h-[min(calc(75dvh-var(--tone-keyboard-inset)),640px)] min-w-0 overflow-y-auto px-4 py-3 sm:px-6",
        className,
      )}
      {...rest}
    >
      {children}
    </div>
  );
}

export function ToneDialogFooter({
  className = "",
  children,
  ...rest
}: React.HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      className={toneCn(
        "flex flex-wrap items-center justify-end gap-2.5 px-4 pt-3 pb-4 sm:px-6 sm:pb-6",
        className,
      )}
      {...rest}
    >
      {children}
    </div>
  );
}

const DIALOG_CONCENTRIC_STYLE = {
  "--tone-parent-radius": "var(--tone-radius-xl)",
  "--tone-parent-pad": "12px",
  "--tone-radius-concentric":
    "min(var(--tone-radius-xl), max(calc(var(--tone-radius-xl) - 12px), var(--tone-radius-sm)))",
} as React.CSSProperties;

export function ToneDialog({
  open,
  onClose,
  onOpenChange,
  title,
  description,
  children,
  footer,
  maxWidth = "md",
  showCloseButton = true,
  mobileSheet = false,
  forceMobileSheet = false,
  role = "dialog",
  closeOnBackdropClick: closeOnBackdropClickProp,
  closeOnEscape = true,
  closeDisabled = false,
  initialFocus,
  finalFocus,
  ariaLabel,
  "aria-label": ariaLabelKebab,
  ariaDescribedby,
  "aria-describedby": ariaDescribedbyKebab,
  headerClassName = "",
  bodyClassName = "",
  footerClassName = "",
  locale: localeProp,
  className = "",
}: ToneDialogProps) {
  const closeOnBackdropClick = closeOnBackdropClickProp ?? role !== "alertdialog";
  const hasBody =
    children !== null &&
    children !== undefined &&
    children !== false &&
    (!Array.isArray(children) ||
      children.some((c) => c !== null && c !== undefined && c !== false));
  const locale = useToneLocale(localeProp);
  const isZh = locale === "zh" || locale === "zh-tw";
  const isMobile = useToneIsMobile();
  const useSheet = role !== "alertdialog" && (forceMobileSheet || (mobileSheet && isMobile));
  useToneVisualViewport({ enabled: open && !useSheet });
  const panelRef = React.useRef<HTMLDivElement | null>(null);
  const portal = useToneBasePortal();
  const dialogId = React.useId();
  const titleId = title ? `${dialogId}-title` : undefined;
  const descriptionId = description ? `${dialogId}-desc` : undefined;
  const resolvedAriaLabel = ariaLabelKebab ?? ariaLabel;
  const resolvedDescribedBy =
    [ariaDescribedbyKebab, ariaDescribedby, descriptionId].filter(Boolean).join(" ") || undefined;
  const handleClose = React.useCallback(() => {
    onClose?.();
    onOpenChange?.(false);
  }, [onClose, onOpenChange]);
  const { isTop, zIndex } = useModalStack(
    open && !useSheet,
    closeOnEscape && !closeDisabled ? handleClose : undefined,
    "modal",
  );

  const widthClass: Record<ToneDialogMaxWidth, string> = {
    sm: "max-w-sm",
    md: "max-w-md",
    lg: "max-w-lg",
    xl: "max-w-xl",
    "2xl": "max-w-2xl",
    full: "max-w-[calc(100vw-2rem)]",
  };

  const handleOpenChange = React.useCallback(
    (nextOpen: boolean, details: { reason: string; cancel: () => void }) => {
      if (nextOpen) return;
      if (closeDisabled) {
        details.cancel();
        return;
      }
      if (!isTop && (details.reason === "escape-key" || details.reason === "outside-press")) {
        details.cancel();
        return;
      }
      if (details.reason === "escape-key" && !closeOnEscape) {
        details.cancel();
        return;
      }
      if (details.reason === "outside-press" && !closeOnBackdropClick) {
        details.cancel();
        return;
      }
      handleClose();
    },
    [closeDisabled, isTop, closeOnEscape, closeOnBackdropClick, handleClose],
  );

  React.useEffect(() => {
    if (!open || useSheet || !isTop || !closeOnEscape || closeDisabled) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.metaKey && e.key === ".") {
        e.preventDefault();
        handleClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, useSheet, isTop, closeOnEscape, closeDisabled, handleClose]);

  const resolveInitialFocus = React.useCallback((): HTMLElement | null => {
    if (initialFocus) return initialFocus();
    const panel = panelRef.current;
    if (!panel) return null;
    const target = panel.querySelector<HTMLElement>(
      "[autofocus], [data-tone-dialog-body] input:not([disabled]), [data-tone-dialog-body] textarea:not([disabled]), [data-tone-dialog-body] select:not([disabled])",
    );
    return target ?? panel;
  }, [initialFocus]);

  if (useSheet) {
    return (
      <ToneSheet
        side="bottom"
        open={open}
        onClose={closeDisabled ? () => {} : handleClose}
        title={title}
        description={description}
        footer={footer}
        showCloseButton={showCloseButton}
        role={role}
        closeOnBackdropClick={closeOnBackdropClick && !closeDisabled}
        closeOnEscape={closeOnEscape && !closeDisabled}
        closeDisabled={closeDisabled}
        ariaLabel={resolvedAriaLabel}
        ariaDescribedby={ariaDescribedbyKebab ?? ariaDescribedby}
        locale={locale}
        className={className}
      >
        {children}
      </ToneSheet>
    );
  }

  const closeButtonNode = showCloseButton ? (
    portal.isInline ? (
      <ToneButton
        variant="ghost"
        size="icon-sm"
        disabled={closeDisabled}
        onClick={handleClose}
        aria-label={isZh ? "关闭对话框" : "Close dialog"}
        className="tone-overlay-close tone-touch-target shrink-0"
      >
        <X size={14} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
      </ToneButton>
    ) : role === "alertdialog" ? (
      <AlertDialog.Close
        disabled={closeDisabled}
        render={
          <ToneButton
            variant="ghost"
            size="icon-sm"
            disabled={closeDisabled}
            aria-label={isZh ? "关闭对话框" : "Close dialog"}
            className="tone-overlay-close tone-touch-target shrink-0"
          />
        }
      >
        <X size={14} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
      </AlertDialog.Close>
    ) : (
      <BaseDialog.Close
        disabled={closeDisabled}
        render={
          <ToneButton
            variant="ghost"
            size="icon-sm"
            disabled={closeDisabled}
            aria-label={isZh ? "关闭对话框" : "Close dialog"}
            className="tone-overlay-close tone-touch-target shrink-0"
          />
        }
      >
        <X size={14} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
      </BaseDialog.Close>
    )
  ) : null;

  const panelBody = (
    <div className="relative z-10 flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden rounded-[inherit]">
      <ToneGlassSurfaceProvider tier="floating">
        {title ? (
          <div
            className={toneCn(
              "flex shrink-0 items-start justify-between gap-3 px-4 pt-4 pb-2 sm:px-6 sm:pt-6",
              headerClassName,
            )}
          >
            <div className="min-w-0 space-y-1">
              {portal.isInline ? (
                <h2
                  id={titleId}
                  className="text-[length:var(--tone-text-base)] leading-snug font-semibold tracking-[var(--tone-tracking-heading)] break-words"
                >
                  {title}
                </h2>
              ) : role === "alertdialog" ? (
                <AlertDialog.Title
                  id={titleId}
                  className="text-[length:var(--tone-text-base)] leading-snug font-semibold tracking-[var(--tone-tracking-heading)] break-words"
                >
                  {title}
                </AlertDialog.Title>
              ) : (
                <BaseDialog.Title
                  id={titleId}
                  className="text-[length:var(--tone-text-base)] leading-snug font-semibold tracking-[var(--tone-tracking-heading)] break-words"
                >
                  {title}
                </BaseDialog.Title>
              )}
              {description &&
                (portal.isInline ? (
                  <p
                    id={descriptionId}
                    className="text-[length:var(--tone-text-caption)] leading-relaxed text-[var(--tone-ink-muted)]"
                  >
                    {description}
                  </p>
                ) : role === "alertdialog" ? (
                  <AlertDialog.Description
                    id={descriptionId}
                    className="text-[length:var(--tone-text-caption)] leading-relaxed text-[var(--tone-ink-muted)]"
                  >
                    {description}
                  </AlertDialog.Description>
                ) : (
                  <BaseDialog.Description
                    id={descriptionId}
                    className="text-[length:var(--tone-text-caption)] leading-relaxed text-[var(--tone-ink-muted)]"
                  >
                    {description}
                  </BaseDialog.Description>
                ))}
            </div>
            {closeButtonNode}
          </div>
        ) : (
          closeButtonNode && (
            <div className="pointer-events-none absolute end-3 top-3 z-20 [&>*]:pointer-events-auto">
              {closeButtonNode}
            </div>
          )
        )}
        {hasBody && (
          <div
            data-tone-dialog-body=""
            className={toneCn(
              "tone-scrollbar min-h-0 min-w-0 flex-1 overflow-y-auto px-4 sm:px-6",
              title ? "py-3" : footer ? "pt-4 pb-3 sm:pt-6" : "py-4 sm:py-6",
              !title && showCloseButton && "pe-14",
              bodyClassName,
            )}
          >
            {children}
          </div>
        )}
        {footer && (
          <div
            className={toneCn(
              "flex shrink-0 flex-wrap items-center justify-end gap-2.5 px-4 pt-3 pb-4 sm:px-6 sm:pb-6",
              footerClassName,
            )}
          >
            {footer}
          </div>
        )}
      </ToneGlassSurfaceProvider>
    </div>
  );

  // SSR / inline test mode fallback: preserves semantic dialog markup when Portal cannot mount.
  if (portal.isInline) {
    return (
      <TonePortal>
        {open && (
          <div
            role={role}
            aria-modal="true"
            aria-labelledby={titleId}
            aria-label={titleId ? undefined : (resolvedAriaLabel ?? (isZh ? "对话框" : "Dialog"))}
            aria-describedby={resolvedDescribedBy}
            onClick={closeOnBackdropClick && !closeDisabled ? handleClose : undefined}
            style={{
              backgroundColor: "var(--tone-scrim)",
              fontFamily: "var(--tone-font-sans)",
              zIndex,
            }}
            className="tone-modal-scrim fixed inset-0 flex items-center justify-center overflow-y-auto p-3 pt-[max(0.75rem,var(--tone-safe-top))] pb-[max(0.75rem,var(--tone-safe-bottom),calc(0.75rem+var(--tone-keyboard-inset)))] sm:p-4 sm:pb-[max(1rem,calc(1rem+var(--tone-keyboard-inset)))]"
          >
            <div
              ref={panelRef}
              tabIndex={-1}
              data-tone-glass-host=""
              data-tone-glass-surface="true"
              onClick={(e) => e.stopPropagation()}
              style={DIALOG_CONCENTRIC_STYLE}
              className={toneCn(
                "tone-glass-floating relative flex max-h-[min(90dvh,calc(100dvh-1.5rem-var(--tone-keyboard-inset)))] w-full min-w-0 flex-col overflow-visible rounded-[var(--tone-radius-xl)] border text-[var(--tone-ink)] outline-none focus-visible:shadow-[var(--tone-shadow-focus)]",
                widthClass[maxWidth],
                className,
              )}
            >
              {panelBody}
            </div>
          </div>
        )}
      </TonePortal>
    );
  }

  if (role === "alertdialog") {
    return (
      <>
        <span ref={portal.probeRef} style={{ display: "none" }} aria-hidden="true" />
        <AlertDialog.Root open={open} onOpenChange={handleOpenChange}>
          <AlertDialog.Portal container={portal.container}>
            <div
              data-tone-portal-layer="true"
              {...portal.attrs}
              className={portal.className || undefined}
              style={{
                display: "contents",
                ...(portal.inlineVars as React.CSSProperties),
              }}
            >
              <AlertDialog.Backdrop
                onClick={closeOnBackdropClick && !closeDisabled && isTop ? handleClose : undefined}
                style={{
                  backgroundColor: "var(--tone-scrim)",
                  zIndex,
                }}
                className="tone-modal-scrim tone-scrim-motion fixed inset-0"
              />
              <AlertDialog.Viewport
                style={{
                  fontFamily: "var(--tone-font-sans)",
                  zIndex,
                }}
                className="pointer-events-none fixed inset-0 flex items-center justify-center overflow-y-auto p-3 pt-[max(0.75rem,var(--tone-safe-top))] pb-[max(0.75rem,var(--tone-safe-bottom),calc(0.75rem+var(--tone-keyboard-inset)))] sm:p-4 sm:pb-[max(1rem,calc(1rem+var(--tone-keyboard-inset)))]"
              >
                <AlertDialog.Popup
                  ref={panelRef}
                  initialFocus={resolveInitialFocus}
                  finalFocus={finalFocus}
                  aria-labelledby={titleId}
                  aria-label={
                    titleId
                      ? undefined
                      : (resolvedAriaLabel ?? (isZh ? "确认对话框" : "Alert dialog"))
                  }
                  aria-describedby={resolvedDescribedBy}
                  data-tone-glass-host=""
                  data-tone-glass-surface="true"
                  style={DIALOG_CONCENTRIC_STYLE}
                  className={toneCn(
                    "tone-glass-floating tone-dialog-motion pointer-events-auto relative flex max-h-[min(90dvh,calc(100dvh-1.5rem-var(--tone-keyboard-inset)))] w-full min-w-0 flex-col overflow-visible rounded-[var(--tone-radius-xl)] border text-[var(--tone-ink)] outline-none focus-visible:shadow-[var(--tone-shadow-focus)]",
                    widthClass[maxWidth],
                    className,
                  )}
                >
                  {panelBody}
                </AlertDialog.Popup>
              </AlertDialog.Viewport>
            </div>
          </AlertDialog.Portal>
        </AlertDialog.Root>
      </>
    );
  }

  return (
    <>
      <span ref={portal.probeRef} style={{ display: "none" }} aria-hidden="true" />
      <BaseDialog.Root
        open={open}
        modal={isTop}
        disablePointerDismissal={!closeOnBackdropClick || closeDisabled || !isTop}
        onOpenChange={handleOpenChange}
      >
        <BaseDialog.Portal container={portal.container}>
          <div
            data-tone-portal-layer="true"
            {...portal.attrs}
            className={portal.className || undefined}
            style={{
              display: "contents",
              ...(portal.inlineVars as React.CSSProperties),
            }}
          >
            <BaseDialog.Backdrop
              style={{
                backgroundColor: "var(--tone-scrim)",
                zIndex,
              }}
              className="tone-modal-scrim tone-scrim-motion fixed inset-0"
            />
            <BaseDialog.Viewport
              style={{
                fontFamily: "var(--tone-font-sans)",
                zIndex,
              }}
              className="pointer-events-none fixed inset-0 flex items-center justify-center overflow-y-auto p-3 pt-[max(0.75rem,var(--tone-safe-top))] pb-[max(0.75rem,var(--tone-safe-bottom),calc(0.75rem+var(--tone-keyboard-inset)))] sm:p-4 sm:pb-[max(1rem,calc(1rem+var(--tone-keyboard-inset)))]"
            >
              <BaseDialog.Popup
                ref={panelRef}
                initialFocus={resolveInitialFocus}
                finalFocus={finalFocus}
                aria-modal="true"
                aria-labelledby={titleId}
                aria-label={
                  titleId ? undefined : (resolvedAriaLabel ?? (isZh ? "对话框" : "Dialog"))
                }
                aria-describedby={resolvedDescribedBy}
                data-tone-glass-host=""
                data-tone-glass-surface="true"
                style={DIALOG_CONCENTRIC_STYLE}
                className={toneCn(
                  "tone-glass-floating tone-dialog-motion pointer-events-auto relative flex max-h-[min(90dvh,calc(100dvh-1.5rem-var(--tone-keyboard-inset)))] w-full min-w-0 flex-col overflow-visible rounded-[var(--tone-radius-xl)] border text-[var(--tone-ink)] outline-none focus-visible:shadow-[var(--tone-shadow-focus)]",
                  widthClass[maxWidth],
                  className,
                )}
              >
                {panelBody}
              </BaseDialog.Popup>
            </BaseDialog.Viewport>
          </div>
        </BaseDialog.Portal>
      </BaseDialog.Root>
    </>
  );
}

export const Dialog = ToneDialog;
export const DialogHeader = ToneDialogHeader;
export const DialogBody = ToneDialogBody;
export const DialogFooter = ToneDialogFooter;
export const DialogAction = ToneDialogAction;
export type DialogProps = ToneDialogProps;
export type DialogMaxWidth = ToneDialogMaxWidth;
export type DialogActionProps = ToneDialogActionProps;
export type DialogActionTone = ToneDialogActionTone;
