"use client";
/* @tone-ui-primitive */

import { ChevronRight, MoreHorizontal } from "lucide-react";
import * as React from "react";
import { toneCn } from "@/lib/tone-cn";
import { sanitizeToneSafeHref, type ToneLocale } from "@/lib/tone-format";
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
  /** Text/spacing size variant (default `"sm"`). */
  size?: "sm" | "md";
  /** Optional SPA router link renderer for non-current crumbs with `href`. */
  renderLink?: (
    item: ToneBreadcrumbItem,
    children: React.ReactNode,
    className: string,
  ) => React.ReactNode;
  /** Optional navigation callback when a collapsed middle crumb with `href` is picked (avoids hard reload). */
  onNavigate?: (href: string, item: ToneBreadcrumbItem) => void;
  locale?: ToneLocale;
  className?: string;
}

function renderToneBreadcrumbItem(
  item: ToneBreadcrumbItem,
  isLast: boolean,
  renderLink?: ToneBreadcrumbProps["renderLink"],
) {
  const content = (
    <span className="inline-flex min-w-0 items-center gap-1.5">
      {item.icon && <span className="inline-flex shrink-0 opacity-75">{item.icon}</span>}
      <span className={isLast ? "max-w-[min(240px,60vw)] truncate" : undefined}>{item.label}</span>
    </span>
  );

  if (isLast) {
    return (
      <span aria-current="page" className="inline-flex min-w-0 font-medium text-[var(--tone-ink)]">
        {content}
      </span>
    );
  }
  const safeHref = sanitizeToneSafeHref(item.href);
  const linkClass =
    "tone-focus tone-touch-target inline-flex cursor-pointer items-center rounded-[var(--tone-radius-sm)] px-1 py-0.5 text-[var(--tone-ink-secondary)] transition-colors duration-[var(--tone-dur-micro)] ease-[var(--tone-ease-out)] hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-ink)]";
  if (safeHref) {
    if (renderLink) {
      return renderLink(item, content, linkClass);
    }
    return (
      <a href={safeHref} onClick={item.onClick} className={linkClass}>
        {content}
      </a>
    );
  }
  if (item.onClick) {
    return (
      <button type="button" onClick={item.onClick} className={linkClass}>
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
      size = "sm",
      renderLink,
      onNavigate,
      locale: localeProp,
      "aria-label": ariaLabelProp,
      className = "",
      ...rest
    },
    ref,
  ) {
    const locale = useToneLocale(localeProp);
    const isZh = locale === "zh" || locale === "zh-tw";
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
        className="tone-rtl-flip shrink-0 text-[var(--tone-ink-faint)]"
      />
    );

    return (
      <nav
        ref={ref}
        aria-label={ariaLabelProp ?? (isZh ? "面包屑导航" : "Breadcrumb")}
        className={toneCn(
          size === "md"
            ? "text-[length:var(--tone-text-caption)]"
            : "text-[length:var(--tone-text-sm)]",
          className,
        )}
        {...rest}
      >
        <ol className="m-0 flex list-none flex-wrap items-center gap-1 p-0">
          {visibleHead.map((item, idx) => {
            const isLast = !shouldCollapse && idx === visibleHead.length - 1;
            return (
              <li key={`${item.label}-${idx}`} className="inline-flex min-w-0 items-center gap-1">
                {idx > 0 && sepNode}
                {renderToneBreadcrumbItem(item, isLast, renderLink)}
              </li>
            );
          })}

          {shouldCollapse && hiddenMiddle.length > 0 && (
            <>
              <li className="inline-flex items-center gap-1">
                {sepNode}
                <ToneDropdownMenu
                  align="start"
                  locale={locale}
                  trigger={
                    <button
                      type="button"
                      aria-label={isZh ? "更多路径" : "More breadcrumbs"}
                      className="tone-focus tone-touch-target inline-flex h-6 w-6 cursor-pointer items-center justify-center rounded-[var(--tone-radius-sm)] text-[var(--tone-ink-secondary)] transition-colors duration-[var(--tone-dur-micro)] ease-[var(--tone-ease-out)] hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-ink)]"
                    >
                      <MoreHorizontal
                        size={14}
                        strokeWidth={TONE_ICON_STROKE}
                        absoluteStrokeWidth
                      />
                    </button>
                  }
                  items={hiddenMiddle.map((hidden, hIdx) => ({
                    id: `crumb-${hIdx}`,
                    label: hidden.label,
                    icon: hidden.icon,
                    onSelect: () => {
                      if (hidden.onClick) {
                        hidden.onClick();
                      } else {
                        const safeHref = sanitizeToneSafeHref(hidden.href);
                        if (safeHref) {
                          if (onNavigate) onNavigate(safeHref, hidden);
                          else if (typeof window !== "undefined") window.location.assign(safeHref);
                        }
                      }
                    },
                  }))}
                />
              </li>
              {visibleTail.map((item, tIdx) => {
                const isLast = tIdx === visibleTail.length - 1;
                return (
                  <li
                    key={`tail-${item.label}-${tIdx}`}
                    className="inline-flex min-w-0 items-center gap-1"
                  >
                    {sepNode}
                    {renderToneBreadcrumbItem(item, isLast, renderLink)}
                  </li>
                );
              })}
            </>
          )}
        </ol>
      </nav>
    );
  },
);

ToneBreadcrumb.displayName = "ToneBreadcrumb";

export const Breadcrumb = ToneBreadcrumb;
export type BreadcrumbItem = ToneBreadcrumbItem;
export type BreadcrumbProps = ToneBreadcrumbProps;
