"use client";
/* @tone-ui-primitive */

import * as React from "react";
import { toneCn } from "@/lib/tone-cn";
import { isToneZhLocale, type ToneLocale } from "@/lib/tone-format";
import { useToneLocale } from "@/lib/tone-runtime";
import { ToneCopyButton } from "@/components/ui/copy-button";

export interface ToneDescriptionItem {
  id?: string;
  label: React.ReactNode;
  value: React.ReactNode;
  span?: 1 | 2 | 3 | 4 | "full";
  mono?: boolean;
  /** Optional copy-to-clipboard button when value is string/number (or explicit text string). */
  copyable?: boolean | string;
}

export interface ToneDescriptionsProps extends Omit<React.HTMLAttributes<HTMLDivElement>, "title"> {
  title?: React.ReactNode;
  extra?: React.ReactNode;
  items: ReadonlyArray<ToneDescriptionItem>;
  columns?: 1 | 2 | 3 | 4;
  layout?: "horizontal" | "vertical";
  density?: "compact" | "default" | "spacious";
  bordered?: boolean;
  emptyFallback?: React.ReactNode;
  locale?: ToneLocale;
}

/**
 * Structured key-value metadata description list with full horizontal + vertical hairline gridlines,
 * `span: 4 | "full"`, `density`, `copyable` items, empty fallback, and safe wrapping.
 */
export const ToneDescriptions = React.forwardRef<HTMLDivElement, ToneDescriptionsProps>(
  function ToneDescriptions(
    {
      title,
      extra,
      items,
      columns = 2,
      layout = "vertical",
      density = "default",
      bordered = true,
      emptyFallback = "—",
      locale: localeProp,
      className = "",
      style,
      ...rest
    },
    ref,
  ) {
    const isZh = isToneZhLocale(useToneLocale(localeProp));

    const gridColsClass: Record<1 | 2 | 3 | 4, string> = {
      1: "grid-cols-1",
      2: "grid-cols-1 sm:grid-cols-2",
      3: "grid-cols-1 sm:grid-cols-2 lg:grid-cols-3",
      4: "grid-cols-1 sm:grid-cols-2 lg:grid-cols-4",
    };

    const spanClass: Record<1 | 2 | 3 | 4 | "full", string> = {
      1: "",
      2: "sm:col-span-2",
      3: "sm:col-span-2 lg:col-span-3",
      4: "sm:col-span-2 lg:col-span-4",
      full: "col-span-full",
    };

    const cellPad =
      density === "compact"
        ? "px-3.5 py-2"
        : density === "spacious"
          ? "px-[var(--tone-card-p)] py-4"
          : "px-[var(--tone-card-p)] py-3";

    return (
      <div
        ref={ref}
        data-slot="descriptions"
        data-density={density}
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
              bordered ? "-ms-px -mt-px" : "gap-x-6 gap-y-4",
            )}
          >
            {items.map((item, idx) => {
              const isEmpty = item.value === null || item.value === undefined || item.value === "";
              const displayValue = isEmpty ? emptyFallback : item.value;
              const copyText =
                typeof item.copyable === "string"
                  ? item.copyable
                  : item.copyable &&
                      (typeof item.value === "string" || typeof item.value === "number")
                    ? String(item.value)
                    : null;

              return (
                <div
                  key={item.id ?? `desc-${idx}`}
                  className={toneCn(
                    "min-w-0",
                    item.span ? spanClass[item.span] : "",
                    layout === "horizontal"
                      ? "flex items-baseline justify-between gap-4"
                      : "flex flex-col gap-1",
                    bordered &&
                      toneCn("border-s border-t border-[var(--tone-border-subtle)]", cellPad),
                  )}
                >
                  <dt
                    className={toneCn(
                      "text-[length:var(--tone-text-sm)] font-medium text-[var(--tone-ink-muted)]",
                      layout === "horizontal" ? "max-w-[45%] shrink-0 break-words" : "shrink-0",
                    )}
                  >
                    {item.label}
                  </dt>
                  <dd
                    style={item.mono ? { fontFamily: "var(--tone-font-mono)" } : undefined}
                    className={toneCn(
                      "tone-tabular m-0 flex min-w-0 items-center gap-1.5 text-[length:var(--tone-text-caption)] font-medium break-words text-[var(--tone-ink)]",
                      layout === "horizontal" && "justify-end text-end",
                    )}
                  >
                    <span className="min-w-0 break-words">{displayValue}</span>
                    {copyText && !isEmpty && (
                      <ToneCopyButton
                        value={copyText}
                        variant="ghost"
                        size="sm"
                        label={isZh ? "复制" : "Copy"}
                        copiedLabel={isZh ? "已复制" : "Copied"}
                        className="shrink-0"
                      />
                    )}
                  </dd>
                </div>
              );
            })}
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
