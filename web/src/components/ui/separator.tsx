"use client";

import { Separator as BaseSeparator } from "@base-ui/react/separator";
import * as React from "react";
import { toneCn } from "@/lib/tone-cn";

export interface ToneSeparatorProps extends React.HTMLAttributes<HTMLDivElement> {
  orientation?: "horizontal" | "vertical";
  label?: React.ReactNode;
  decorative?: boolean;
}

export const ToneSeparator = React.forwardRef<HTMLDivElement, ToneSeparatorProps>(
  function ToneSeparator(
    { orientation = "horizontal", label, decorative = false, className = "", ...rest },
    ref,
  ) {
    if (orientation === "horizontal" && label !== undefined) {
      return (
        <BaseSeparator
          ref={ref}
          orientation="horizontal"
          role={decorative ? "none" : undefined}
          aria-orientation={decorative ? undefined : "horizontal"}
          className={toneCn("flex w-full items-center gap-3", className)}
          {...rest}
        >
          <span aria-hidden="true" className="h-px flex-1 bg-[var(--tone-border)]" />
          <span className="shrink-0 text-[length:var(--tone-text-sm)] font-medium text-[var(--tone-ink-muted)]">
            {label}
          </span>
          <span aria-hidden="true" className="h-px flex-1 bg-[var(--tone-border)]" />
        </BaseSeparator>
      );
    }

    return (
      <BaseSeparator
        ref={ref}
        orientation={orientation}
        role={decorative ? "none" : undefined}
        aria-orientation={decorative ? undefined : orientation}
        className={toneCn(
          orientation === "vertical"
            ? "h-full min-h-[16px] w-px shrink-0 bg-[var(--tone-border)]"
            : "h-px w-full shrink-0 bg-[var(--tone-border)]",
          className,
        )}
        {...rest}
      />
    );
  },
);

ToneSeparator.displayName = "ToneSeparator";

export const Separator = ToneSeparator;
export type SeparatorProps = ToneSeparatorProps;
