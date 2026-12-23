"use client";
/* @tone-ui-primitive */

import { Collapsible as BaseCollapsible } from "@base-ui/react/collapsible";
import { ChevronDown } from "lucide-react";
import { m as motion } from "motion/react";
import * as React from "react";
import { toneCn } from "@/lib/tone-cn";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { TONE_INSTANT_TRANSITION, TONE_SPRING_SNAPPY } from "@/lib/tone-motion";
import { useToneMotionTransition } from "@/lib/tone-runtime";

export interface ToneCollapsibleProps {
  open?: boolean;
  defaultOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
  disabled?: boolean;
  variant?: "plain" | "bordered";
  showChevron?: boolean;
  chevronSide?: "start" | "end";
  trigger: React.ReactNode;
  children: React.ReactNode;
  className?: string;
}

export const ToneCollapsible = React.forwardRef<HTMLDivElement, ToneCollapsibleProps>(
  function ToneCollapsible(
    {
      open: controlledOpen,
      defaultOpen = false,
      onOpenChange,
      disabled = false,
      variant = "plain",
      showChevron = true,
      chevronSide = "end",
      trigger,
      children,
      className = "",
    },
    ref,
  ) {
    const chevronTx = useToneMotionTransition(TONE_SPRING_SNAPPY, TONE_INSTANT_TRANSITION);
    const [internalOpen, setInternalOpen] = React.useState(defaultOpen);
    const isOpen = controlledOpen ?? internalOpen;
    const isBordered = variant === "bordered";

    const chevronNode = showChevron ? (
      <motion.span
        animate={{ rotate: isOpen ? 180 : 0 }}
        transition={chevronTx}
        className="inline-flex shrink-0 text-[var(--tone-ink-muted)]"
      >
        <ChevronDown size={14} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
      </motion.span>
    ) : null;

    return (
      <BaseCollapsible.Root
        ref={ref}
        open={isOpen}
        disabled={disabled}
        onOpenChange={(next) => {
          if (disabled) return;
          if (controlledOpen === undefined) setInternalOpen(next);
          onOpenChange?.(next);
        }}
        className={toneCn(
          isBordered &&
            "rounded-[var(--tone-radius-lg)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)]",
          className,
        )}
      >
        <BaseCollapsible.Trigger
          disabled={disabled}
          className={toneCn(
            "tone-focus tone-pressable flex w-full items-center justify-between gap-2 rounded-[var(--tone-radius-md)] py-[var(--tone-row-py)] text-start text-[length:var(--tone-text-caption)] font-medium text-[var(--tone-ink)] transition-colors duration-[var(--tone-dur-micro)] ease-[var(--tone-ease-out)] hover:bg-[var(--tone-bg-hover)] [@media(hover:none),(pointer:coarse)]:min-h-[44px]",
            isBordered ? "px-3.5" : "px-2.5",
            disabled ? "cursor-not-allowed opacity-45" : "cursor-pointer",
          )}
        >
          {chevronSide === "start" && chevronNode}
          <span className="min-w-0 flex-1">{trigger}</span>
          {chevronSide === "end" && chevronNode}
        </BaseCollapsible.Trigger>
        <BaseCollapsible.Panel className="grid grid-rows-[1fr] overflow-hidden opacity-100 transition-[grid-template-rows,opacity] duration-[var(--tone-dur-panel)] ease-[var(--tone-ease-out)] data-[ending-style]:grid-rows-[0fr] data-[ending-style]:opacity-0 data-[ending-style]:duration-[var(--tone-dur-page-exit)] data-[ending-style]:ease-[var(--tone-ease-exit)] data-[starting-style]:grid-rows-[0fr] data-[starting-style]:opacity-0">
          <div className="min-h-0 overflow-hidden">
            <div className={toneCn("pt-1 pb-2.5", isBordered ? "px-3.5" : "px-2.5")}>
              {children}
            </div>
          </div>
        </BaseCollapsible.Panel>
      </BaseCollapsible.Root>
    );
  },
);

ToneCollapsible.displayName = "ToneCollapsible";

export const Collapsible = ToneCollapsible;
export type CollapsibleProps = ToneCollapsibleProps;
