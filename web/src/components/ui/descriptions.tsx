"use client";
/* @tone-ui-primitive */

import * as React from "react";
import { toneCn } from "@/lib/tone-cn";

export interface ToneDescriptionItem {
  id?: string;
  label: React.ReactNode;
  value: React.ReactNode;
  span?: 1 | 2 | 3;
  mono?: boolean;
}

export interface ToneDescriptionsProps extends Omit<React.HTMLAttributes<HTMLDivElement>, "title"> {
  title?: React.ReactNode;
  extra?: React.ReactNode;
  items: ReadonlyArray<ToneDescriptionItem>;
  columns?: 1 | 2 | 3 | 4;
  layout?: "horizontal" | "vertical";
  bordered?: boolean;
}

/**
 * Structured key-value metadata description list with responsive grid columns and tabular alignment.
 */
export const ToneDescriptions = React.forwardRef<HTMLDivElement, ToneDescriptionsProps>(
  function ToneDescriptions(
    {
      title,
      extra,
      items,
      columns = 2,
      layout = "vertical",
      bordered = true,
      className = "",
      style,
      ...rest
    },
    ref,
  ) {
    const gridColsClass: Record<1 | 2 | 3 | 4, string> = {
      1: "grid-cols-1",
      2: "grid-cols-1 sm:grid-cols-2",
      3: "grid-cols-1 sm:grid-cols-2 lg:grid-cols-3",
      4: "grid-cols-1 sm:grid-cols-2 lg:grid-cols-4",
    };

    const spanClass: Record<1 | 2 | 3, string> = {
      1: "",
      2: "sm:col-span-2",
      3: "sm:col-span-2 lg:col-span-3",
    };

    return (
      <div
        ref={ref}
        data-slot={bordered ? "card" : undefined}
        style={{ fontFamily: "var(--tone-font-sans)", ...style }}
        className={toneCn("min-w-0", bordered && "tone-card overflow-hidden", className)}
        {...rest}
      >
        {(title || extra) && (
          <div
            className={toneCn(
              "flex flex-wrap items-center justify-between gap-2",
              bordered
                ? "border-b border-[var(--tone-border)] px-[var(--tone-card-p)] py-3.5"
                : "mb-3",
            )}
          >
            {title && (
              <div className="text-[length:var(--tone-text-base)] font-semibold tracking-[var(--tone-tracking-heading)] text-[var(--tone-ink)]">
                {title}
              </div>
            )}
            {extra && <div className="flex shrink-0 items-center gap-2">{extra}</div>}
          </div>
        )}
        <div className={toneCn(bordered && "overflow-hidden")}>
          <dl
            className={toneCn(
              "m-0 grid",
              gridColsClass[columns],
              bordered ? "-mt-px" : "gap-x-6 gap-y-4",
            )}
          >
            {items.map((item, idx) => (
              <div
                key={item.id ?? `desc-${idx}`}
                className={toneCn(
                  "min-w-0",
                  item.span ? spanClass[item.span] : "",
                  layout === "horizontal"
                    ? "flex items-baseline justify-between gap-4"
                    : "flex flex-col gap-1",
                  bordered &&
                    "border-t border-[var(--tone-border-subtle)] px-[var(--tone-card-p)] py-3",
                )}
              >
                <dt className="shrink-0 text-[length:var(--tone-text-sm)] font-medium text-[var(--tone-ink-muted)]">
                  {item.label}
                </dt>
                <dd
                  style={item.mono ? { fontFamily: "var(--tone-font-mono)" } : undefined}
                  className={toneCn(
                    "tone-tabular m-0 min-w-0 text-[length:var(--tone-text-caption)] font-medium text-[var(--tone-ink)]",
                    layout === "horizontal" && "text-right",
                  )}
                >
                  {item.value}
                </dd>
              </div>
            ))}
          </dl>
        </div>
      </div>
    );
  },
);

ToneDescriptions.displayName = "ToneDescriptions";

export const Descriptions = ToneDescriptions;
export type DescriptionItem = ToneDescriptionItem;
export type DescriptionsProps = ToneDescriptionsProps;
