"use client";
/* @tone-ui-primitive */

import * as React from "react";

import { toneCn } from "@/lib/tone-cn";

export interface TonePageHeaderProps {
  /** Optional breadcrumb navigation (e.g. `<ToneBreadcrumb items={...} />`) */
  breadcrumb?: React.ReactNode;
  /** Primary page heading styled with `.tone-display-heading` */
  title: React.ReactNode;
  /** Semantic heading level for the title (default `"h1"`; pass `"h2"` or `"h3"` in embedded previews) */
  headingAs?: "h1" | "h2" | "h3";
  /** Optional concise status indicator or badge rendered next to the title */
  status?: React.ReactNode;
  /** Optional concise business metadata (counts, environment, timestamps) */
  meta?: React.ReactNode;
  /** Responsive action bar aligned right on desktop and wrapped cleanly on mobile */
  actions?: React.ReactNode;
  /** Render a hairline bottom border below the header (default `true`) */
  bordered?: boolean;
  className?: string;
}

export function TonePageHeader({
  breadcrumb,
  title,
  headingAs = "h1",
  status,
  meta,
  actions,
  bordered = true,
  className = "",
}: TonePageHeaderProps) {
  const HeadingTag = headingAs;
  return (
    <div
      data-slot="tone-page-header"
      style={{
        gap: "var(--tone-space-2)",
        paddingBottom: bordered ? "var(--tone-space-5)" : undefined,
      }}
      className={toneCn(
        "flex flex-col",
        bordered && "border-b border-[var(--tone-border)]",
        className,
      )}
    >
      {breadcrumb && <div className="min-w-0">{breadcrumb}</div>}

      <div
        style={{ gap: "var(--tone-space-3)" }}
        className="flex min-w-0 flex-wrap items-start justify-between"
      >
        <div
          style={{ gap: "var(--tone-space-1)" }}
          className="flex min-w-[min(100%,11rem)] flex-1 flex-col"
        >
          <div
            style={{ gap: "var(--tone-gap-inline)" }}
            className="flex min-w-0 flex-wrap items-center"
          >
            <HeadingTag
              style={{ fontSize: "var(--tone-text-2xl)" }}
              className="tone-display-heading min-w-0 break-words text-[var(--tone-ink)]"
            >
              {title}
            </HeadingTag>
            {status && <span className="shrink-0">{status}</span>}
          </div>
          {meta && (
            <div
              style={{ fontSize: "var(--tone-text-sm)" }}
              className="tone-tabular flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-[var(--tone-ink-muted)]"
            >
              {meta}
            </div>
          )}
        </div>

        {actions && (
          <div
            style={{ gap: "var(--tone-space-2)" }}
            className="flex max-w-full min-w-0 flex-wrap items-center sm:justify-end"
          >
            {actions}
          </div>
        )}
      </div>
    </div>
  );
}
