"use client";

import * as React from "react";
import type { ToneLocale } from "@/lib/tone-format";
import { useToneLocale } from "@/lib/tone-runtime";
import { ToneButton } from "@/components/ui/button";
import { ToneDialog } from "@/components/ui/dialog";

/* ==========================================================================
 * 3. Feedback & Overlay Components (11 Exports)
 * ========================================================================== */

export function ToneConfirmDialog({
  open,
  onClose,
  onConfirm,
  title,
  message,
  confirmLabel,
  cancelLabel,
  destructive = false,
  loading = false,
  locale: localeProp,
}: {
  open: boolean;
  onClose: () => void;
  onConfirm: () => void;
  title: string;
  message?: string;
  confirmLabel?: string;
  cancelLabel?: string;
  destructive?: boolean;
  loading?: boolean;
  locale?: ToneLocale;
}) {
  const locale = useToneLocale(localeProp);
  const isZh = locale === "zh";
  const messageId = React.useId();

  return (
    <ToneDialog
      open={open}
      onClose={onClose}
      title={title}
      role="alertdialog"
      ariaDescribedby={message ? messageId : undefined}
      closeOnBackdropClick={!loading}
      closeOnEscape={!loading}
      closeDisabled={loading}
      locale={locale}
      maxWidth="sm"
      footer={
        <>
          <ToneButton variant="secondary" size="sm" disabled={loading} onClick={onClose}>
            {cancelLabel ?? (isZh ? "取消" : "Cancel")}
          </ToneButton>
          <ToneButton
            variant={destructive ? "destructive" : "primary"}
            size="sm"
            loading={loading}
            onClick={onConfirm}
          >
            {confirmLabel ?? (isZh ? "确认" : "Confirm")}
          </ToneButton>
        </>
      }
    >
      {message && (
        <p
          id={messageId}
          className="text-[length:var(--tone-text-caption)] leading-relaxed text-[var(--tone-ink-secondary)]"
        >
          {message}
        </p>
      )}
    </ToneDialog>
  );
}

export const ConfirmDialog = ToneConfirmDialog;
