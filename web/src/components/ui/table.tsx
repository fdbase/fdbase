"use client";
/* @tone-ui-primitive */

import { ArrowUp, ArrowUpDown } from "lucide-react";
import * as React from "react";
import { toneCn } from "@/lib/tone-cn";
import { TONE_ICON_STROKE } from "@/components/ui/icons";

export type ToneTableDensity = "compact" | "default" | "spacious";
export type ToneTableSortDirection = "asc" | "desc" | null;

interface ToneTableContextValue {
  density: ToneTableDensity;
  stickyHeader: boolean;
}

const ToneTableContext = React.createContext<ToneTableContextValue>({
  density: "default",
  stickyHeader: false,
});

export interface ToneTableProps extends React.TableHTMLAttributes<HTMLTableElement> {
  wrapperClassName?: string;
  scrollContainerClassName?: string;
  bordered?: boolean;
  density?: ToneTableDensity;
  stickyHeader?: boolean;
  /** Optional scroll container max height (recommended when `stickyHeader` is `true`). */
  maxHeight?: number | string;
}

/**
 * Semantic HTML table primitives with configurable density (`compact | default | spacious`),
 * decoupled card frame + scrollable viewport (so horizontal scroll and sticky headers work
 * reliably even when `bordered={true}`), dynamic horizontal scroll edge fades, and tabular numerals.
 */
export const ToneTable = React.forwardRef<HTMLTableElement, ToneTableProps>(function ToneTable(
  {
    wrapperClassName = "",
    scrollContainerClassName = "",
    bordered = true,
    density = "default",
    stickyHeader = false,
    maxHeight,
    className = "",
    style,
    ...rest
  },
  ref,
) {
  const scrollRef = React.useRef<HTMLDivElement | null>(null);
  const [scrollCue, setScrollCue] = React.useState<{ start: boolean; end: boolean }>({
    start: false,
    end: false,
  });

  const updateScrollCue = React.useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const overflow = el.scrollWidth - el.clientWidth;
    if (overflow <= 1) {
      setScrollCue((prev) => (prev.start || prev.end ? { start: false, end: false } : prev));
      return;
    }
    const isRtl = typeof window !== "undefined" && window.getComputedStyle(el).direction === "rtl";
    const rawLeft = el.scrollLeft;
    const normStart = isRtl ? Math.abs(rawLeft) : rawLeft;
    const nextStart = normStart > 2;
    const nextEnd = normStart < overflow - 2;
    setScrollCue((prev) =>
      prev.start === nextStart && prev.end === nextEnd ? prev : { start: nextStart, end: nextEnd },
    );
  }, []);

  React.useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    updateScrollCue();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(updateScrollCue);
    ro.observe(el);
    const tableEl = el.querySelector("table");
    if (tableEl) ro.observe(tableEl);
    return () => ro.disconnect();
  }, [updateScrollCue]);

  const ctxValue = React.useMemo<ToneTableContextValue>(
    () => ({ density, stickyHeader }),
    [density, stickyHeader],
  );

  const resolvedMaxHeight =
    maxHeight !== undefined
      ? typeof maxHeight === "number"
        ? `${maxHeight}px`
        : maxHeight
      : undefined;
  const edgeFadeFrom = bordered ? "from-[var(--tone-bg-card)]" : "from-[var(--tone-bg-surface)]";

  return (
    <ToneTableContext.Provider value={ctxValue}>
      <div
        data-slot="table-container"
        data-density={density}
        className={toneCn(
          "relative w-full min-w-0",
          bordered ? "tone-card" : "bg-[var(--tone-bg-surface)]",
          wrapperClassName,
        )}
      >
        <div
          ref={scrollRef}
          onScroll={updateScrollCue}
          style={resolvedMaxHeight ? { maxHeight: resolvedMaxHeight } : undefined}
          className={toneCn(
            "tone-scrollbar w-full overflow-x-auto",
            bordered && "rounded-[inherit]",
            (stickyHeader || resolvedMaxHeight !== undefined) && "overflow-y-auto",
            scrollContainerClassName,
          )}
        >
          <table
            ref={ref}
            data-slot="table"
            style={{ fontFamily: "var(--tone-font-sans)", ...style }}
            className={toneCn(
              "tone-tabular w-full caption-bottom border-collapse text-start text-[length:var(--tone-text-caption)] text-[var(--tone-ink)]",
              className,
            )}
            {...rest}
          />
        </div>
        {scrollCue.start && (
          <div
            aria-hidden="true"
            className={toneCn(
              "pointer-events-none absolute inset-y-0 start-0 w-6 rounded-s-[inherit] bg-gradient-to-r to-transparent rtl:bg-gradient-to-l",
              edgeFadeFrom,
            )}
          />
        )}
        {scrollCue.end && (
          <div
            aria-hidden="true"
            className={toneCn(
              "pointer-events-none absolute inset-y-0 end-0 w-6 rounded-e-[inherit] bg-gradient-to-l to-transparent rtl:bg-gradient-to-r",
              edgeFadeFrom,
            )}
          />
        )}
      </div>
    </ToneTableContext.Provider>
  );
});

ToneTable.displayName = "ToneTable";

export const ToneTableHeader = React.forwardRef<
  HTMLTableSectionElement,
  React.HTMLAttributes<HTMLTableSectionElement>
>(function ToneTableHeader({ className = "", ...rest }, ref) {
  const { stickyHeader } = React.useContext(ToneTableContext);
  return (
    <thead
      ref={ref}
      data-slot="table-header"
      className={toneCn(
        "border-b border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] [&_tr]:border-b-0",
        stickyHeader && "sticky top-0 z-10 shadow-[inset_0_-1px_0_var(--tone-border)]",
        className,
      )}
      {...rest}
    />
  );
});

ToneTableHeader.displayName = "ToneTableHeader";

export const ToneTableBody = React.forwardRef<
  HTMLTableSectionElement,
  React.HTMLAttributes<HTMLTableSectionElement>
>(function ToneTableBody({ className = "", ...rest }, ref) {
  return (
    <tbody
      ref={ref}
      data-slot="table-body"
      className={toneCn("divide-y divide-[var(--tone-border-subtle)]", className)}
      {...rest}
    />
  );
});

ToneTableBody.displayName = "ToneTableBody";

export const ToneTableFooter = React.forwardRef<
  HTMLTableSectionElement,
  React.HTMLAttributes<HTMLTableSectionElement>
>(function ToneTableFooter({ className = "", ...rest }, ref) {
  return (
    <tfoot
      ref={ref}
      data-slot="table-footer"
      className={toneCn(
        "border-t border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] font-medium text-[var(--tone-ink)]",
        className,
      )}
      {...rest}
    />
  );
});

ToneTableFooter.displayName = "ToneTableFooter";

export const ToneTableRow = React.forwardRef<
  HTMLTableRowElement,
  React.HTMLAttributes<HTMLTableRowElement>
>(function ToneTableRow({ className = "", ...rest }, ref) {
  return (
    <tr
      ref={ref}
      data-slot="table-row"
      className={toneCn(
        "transition-colors duration-[var(--tone-dur-micro)] ease-[var(--tone-ease-out)] hover:bg-[var(--tone-bg-hover)] data-[state=selected]:bg-[var(--tone-bg-selected)]",
        className,
      )}
      {...rest}
    />
  );
});

ToneTableRow.displayName = "ToneTableRow";

export interface ToneTableHeadProps extends Omit<
  React.ThHTMLAttributes<HTMLTableCellElement>,
  "align"
> {
  sortable?: boolean;
  sortDirection?: ToneTableSortDirection;
  onSort?: () => void;
  align?: "start" | "center" | "end";
}

export const ToneTableHead = React.forwardRef<HTMLTableCellElement, ToneTableHeadProps>(
  function ToneTableHead(
    {
      sortable = false,
      sortDirection = null,
      onSort,
      align,
      scope = "col",
      className = "",
      children,
      ...rest
    },
    ref,
  ) {
    const { density } = React.useContext(ToneTableContext);
    const padClass =
      density === "compact" ? "px-3 py-2" : density === "spacious" ? "px-4 py-3" : "px-3.5 py-2.5";

    const inferredEnd =
      align === "end" ||
      (!align && (className.includes("text-end") || className.includes("text-right")));
    const alignClass =
      align === "end"
        ? "text-end"
        : align === "center"
          ? "text-center"
          : align === "start"
            ? "text-start"
            : "text-start";

    const ariaSort = sortable
      ? sortDirection === "asc"
        ? "ascending"
        : sortDirection === "desc"
          ? "descending"
          : "none"
      : rest["aria-sort"];

    return (
      <th
        ref={ref}
        data-slot="table-head"
        scope={scope}
        aria-sort={ariaSort}
        className={toneCn(
          padClass,
          alignClass,
          "align-middle text-[length:var(--tone-text-sm)] font-medium whitespace-nowrap text-[var(--tone-ink-secondary)]",
          className,
        )}
        {...rest}
      >
        {sortable ? (
          <button
            type="button"
            onClick={onSort}
            className={toneCn(
              "tone-focus inline-flex cursor-pointer items-center gap-1 rounded-[var(--tone-radius-sm)] text-inherit transition-colors duration-[var(--tone-dur-micro)] ease-[var(--tone-ease-out)] hover:text-[var(--tone-ink)]",
              density !== "compact" && "tone-touch-target",
              inferredEnd && "flex-row-reverse",
            )}
          >
            <span>{children}</span>
            {sortDirection === "asc" || sortDirection === "desc" ? (
              <ArrowUp
                size={12}
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
                className={toneCn(
                  "transition-transform duration-[var(--tone-dur-micro)] ease-[var(--tone-ease-out)]",
                  sortDirection === "desc" && "rotate-180",
                )}
              />
            ) : (
              <ArrowUpDown
                size={12}
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
                className="text-[var(--tone-ink-muted)]"
              />
            )}
          </button>
        ) : (
          children
        )}
      </th>
    );
  },
);

ToneTableHead.displayName = "ToneTableHead";

export const ToneTableCell = React.forwardRef<
  HTMLTableCellElement,
  React.TdHTMLAttributes<HTMLTableCellElement>
>(function ToneTableCell({ className = "", ...rest }, ref) {
  const { density } = React.useContext(ToneTableContext);
  const padClass =
    density === "compact"
      ? "px-3 py-1.5"
      : density === "spacious"
        ? "px-4 py-3.5"
        : "px-3.5 py-[var(--tone-row-py)]";

  return (
    <td
      ref={ref}
      data-slot="table-cell"
      className={toneCn(padClass, "align-middle text-[var(--tone-ink-secondary)]", className)}
      {...rest}
    />
  );
});

ToneTableCell.displayName = "ToneTableCell";

export const ToneTableCaption = React.forwardRef<
  HTMLTableCaptionElement,
  React.HTMLAttributes<HTMLTableCaptionElement>
>(function ToneTableCaption({ className = "", ...rest }, ref) {
  return (
    <caption
      ref={ref}
      data-slot="table-caption"
      className={toneCn(
        "py-2.5 text-center text-[length:var(--tone-text-sm)] text-[var(--tone-ink-muted)]",
        className,
      )}
      {...rest}
    />
  );
});

ToneTableCaption.displayName = "ToneTableCaption";

export const Table = ToneTable;
export const TableHeader = ToneTableHeader;
export const TableBody = ToneTableBody;
export const TableFooter = ToneTableFooter;
export const TableRow = ToneTableRow;
export const TableHead = ToneTableHead;
export const TableCell = ToneTableCell;
export const TableCaption = ToneTableCaption;
export type TableProps = ToneTableProps;
export type TableDensity = ToneTableDensity;
export type TableSortDirection = ToneTableSortDirection;
export type TableHeadProps = ToneTableHeadProps;
