"use client";

import { ChevronRight, MoreHorizontal } from "lucide-react";
import * as React from "react";
import { toneCn } from "@/lib/tone-cn";
import type { ToneLocale } from "@/lib/tone-format";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { useToneLocale } from "@/lib/tone-runtime";
import { ToneDropdownMenu } from "@/components/ui/dropdown-menu";

export interface ToneBreadcrumbItem {
  label: string;
  href?: string;
  icon?: React.ReactNode;
  onClick?: () => void;
}

export interface ToneBreadcrumbProps extends React.HTMLAttributes<HTMLElement> {
  items: ReadonlyArray<ToneBreadcrumbItem>;
  /** Collapse middle crumbs into an interactive ellipsis menu when `items.length > maxItems`. */
  maxItems?: number;
  /** Custom separator node between crumbs (defaults to `ChevronRight`). */
  separator?: React.ReactNode;
  locale?: ToneLocale;
  className?: string;
}

function renderToneBreadcrumbItem(item: ToneBreadcrumbItem, isLast: boolean) {
  const content = (
    <span className="inline-flex items-center gap-1.5">
      {item.icon && <span className="inline-flex shrink-0 opacity-75">{item.icon}</span>}
      <span>{item.label}</span>
    </span>
  );

  if (isLast) {
    return (
      <span aria-current="page" className="font-medium text-[var(--tone-ink)]">
        {content}
      </span>
    );
  }
  if (item.href) {
    return (
      <a
        href={item.href}
        onClick={item.onClick}
        className="tone-focus cursor-pointer rounded-[var(--tone-radius-sm)] px-1 py-0.5 text-[var(--tone-ink-secondary)] transition-colors hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-ink)]"
      >
        {content}
      </a>
    );
  }
  if (item.onClick) {
    return (
      <button
        type="button"
        onClick={item.onClick}
        className="tone-focus cursor-pointer rounded-[var(--tone-radius-sm)] px-1 py-0.5 text-[var(--tone-ink-secondary)] transition-colors hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-ink)]"
      >
        {content}
      </button>
    );
  }
  return <span className="text-[var(--tone-ink-secondary)]">{content}</span>;
}

export const ToneBreadcrumb = React.forwardRef<HTMLElement, ToneBreadcrumbProps>(
  function ToneBreadcrumb(
    {
      items,
      maxItems,
      separator,
      locale: localeProp,
      "aria-label": ariaLabelProp,
      className = "",
      ...rest
    },
    ref,
  ) {
    const locale = useToneLocale(localeProp);
    const isZh = locale === "zh";
    const shouldCollapse = typeof maxItems === "number" && maxItems >= 3 && items.length > maxItems;

    const visibleHead = shouldCollapse ? items.slice(0, 1) : items;
    const hiddenMiddle = shouldCollapse ? items.slice(1, items.length - (maxItems - 2)) : [];
    const visibleTail = shouldCollapse ? items.slice(items.length - (maxItems - 2)) : [];

    const sepNode = separator ?? (
      <ChevronRight
        size={13}
        strokeWidth={TONE_ICON_STROKE}
        absoluteStrokeWidth
        aria-hidden="true"
        className="shrink-0 text-[var(--tone-ink-faint)]"
      />
    );

    return (
      <nav
        ref={ref}
        aria-label={ariaLabelProp ?? (isZh ? "面包屑导航" : "Breadcrumb")}
        className={toneCn(
          "flex flex-wrap items-center gap-1 text-[length:var(--tone-text-sm)]",
          className,
        )}
        {...rest}
      >
        {visibleHead.map((item, idx) => {
          const isLast = !shouldCollapse && idx === visibleHead.length - 1;
          return (
            <React.Fragment key={`${item.label}-${idx}`}>
              {idx > 0 && sepNode}
              {renderToneBreadcrumbItem(item, isLast)}
            </React.Fragment>
          );
        })}

        {shouldCollapse && hiddenMiddle.length > 0 && (
          <>
            {sepNode}
            <ToneDropdownMenu
              align="start"
              locale={locale}
              trigger={
                <button
                  type="button"
                  aria-label={isZh ? "更多路径" : "More breadcrumbs"}
                  className="tone-focus inline-flex h-6 w-6 cursor-pointer items-center justify-center rounded-[var(--tone-radius-sm)] text-[var(--tone-ink-secondary)] transition-colors hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-ink)]"
                >
                  <MoreHorizontal size={14} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                </button>
              }
              items={hiddenMiddle.map((hidden, hIdx) => ({
                id: `crumb-${hIdx}`,
                label: hidden.label,
                icon: hidden.icon,
                onSelect: () => {
                  if (hidden.onClick) hidden.onClick();
                  else if (hidden.href && typeof window !== "undefined") {
                    window.location.assign(hidden.href);
                  }
                },
              }))}
            />
            {visibleTail.map((item, tIdx) => {
              const isLast = tIdx === visibleTail.length - 1;
              return (
                <React.Fragment key={`tail-${item.label}-${tIdx}`}>
                  {sepNode}
                  {renderToneBreadcrumbItem(item, isLast)}
                </React.Fragment>
              );
            })}
          </>
        )}
      </nav>
    );
  },
);

ToneBreadcrumb.displayName = "ToneBreadcrumb";

export const Breadcrumb = ToneBreadcrumb;
export type BreadcrumbItem = ToneBreadcrumbItem;
export type BreadcrumbProps = ToneBreadcrumbProps;
