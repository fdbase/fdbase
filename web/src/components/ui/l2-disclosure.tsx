"use client";

import * as React from "react";

import { ToneBadge } from "@/components/ui/badge";
import { ToneCollapsible } from "@/components/ui/collapsible";
import { ToneCopyButton } from "@/components/ui/copy-button";
import { toneCn } from "@/lib/tone-cn";
import { isToneZhLocale, type ToneLocale } from "@/lib/tone-format";
import { useToneLocale } from "@/lib/tone-runtime";

export interface ToneL2DisclosureProps {
  /** Human-readable trigger label (defaults to "高级详情" / "Advanced details"). */
  label?: React.ReactNode;
  /** Optional override/item count badge shown quietly beside the trigger label. */
  count?: number;
  open?: boolean;
  defaultOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
  /** Optional diagnostic text that exposes a one-click copy action inside the expanded L2 panel. */
  copyValue?: string;
  copyLabel?: string;
  variant?: "plain" | "bordered";
  locale?: ToneLocale;
  className?: string;
  children: React.ReactNode;
}

/**
 * Progressive Disclosure L2 container for technical diagnostics and advanced parameters.
 * Collapsed by default so L0 surfaces stay focused on human intent without sacrificing capability.
 */
export function ToneL2Disclosure({
  label,
  count,
  open,
  defaultOpen = false,
  onOpenChange,
  copyValue,
  copyLabel,
  variant = "plain",
  locale: localeProp,
  className = "",
  children,
}: ToneL2DisclosureProps) {
  const locale = useToneLocale(localeProp);
  const isZh = isToneZhLocale(locale);
  const resolvedLabel = label ?? (isZh ? "技术详情" : "Technical details");
  const resolvedCopyLabel = copyLabel ?? (isZh ? "复制诊断信息" : "Copy diagnostics");

  return (
    <div
      data-slot="tone-l2-disclosure"
      data-hci-layer="l2"
      className={toneCn("min-w-0", className)}
    >
      <ToneCollapsible
        open={open}
        defaultOpen={defaultOpen}
        onOpenChange={onOpenChange}
        variant={variant}
        trigger={
          <span className="inline-flex min-w-0 items-center gap-1.5 text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink-muted)]">
            <span className="truncate">{resolvedLabel}</span>
            {typeof count === "number" && count > 0 && (
              <ToneBadge tone="neutral" className="tone-tabular">
                {count}
              </ToneBadge>
            )}
          </span>
        }
      >
        <div className="space-y-2.5 text-[length:var(--tone-text-xs)] text-[var(--tone-ink-secondary)]">
          {children}
          {copyValue && (
            <div className="flex justify-end pt-0.5">
              <ToneCopyButton
                value={copyValue}
                label={resolvedCopyLabel}
                variant="ghost"
                size="xs"
                locale={locale}
              />
            </div>
          )}
        </div>
      </ToneCollapsible>
    </div>
  );
}

ToneL2Disclosure.displayName = "ToneL2Disclosure";
