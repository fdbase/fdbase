"use client";

/* @tone-ui-primitive */

import * as React from "react";

export interface ToneSettingsSectionProps {
  /** Group heading rendered on the left column (desktop) or top (mobile) */
  title: React.ReactNode;
  /** Optional concise operational hint or policy summary */
  hint?: React.ReactNode;
  /** Optional status pill or metadata next to the section title */
  status?: React.ReactNode;
  /** Optional footer bar inside the card surface (e.g. save action + updated time) */
  footer?: React.ReactNode;
  /** Wrap children in the default `.tone-card` surface (default `true`) */
  surface?: boolean;
  /** Render a top hairline divider above the section (default `false`) */
  bordered?: boolean;
  className?: string;
  contentClassName?: string;
  children: React.ReactNode;
}

export function ToneSettingsSection({
  title,
  hint,
  status,
  footer,
  surface = true,
  bordered = false,
  className = "",
  contentClassName = "",
  children,
}: ToneSettingsSectionProps) {
  return (
    <section
      style={{
        paddingTop: bordered ? "var(--tone-gap-section)" : undefined,
      }}
      className={[
        "grid grid-cols-1 gap-[var(--tone-space-4)] md:grid-cols-12 md:gap-[var(--tone-gap-section)]",
        bordered ? "border-t border-[var(--tone-border)]" : "",
        className,
      ].join(" ")}
    >
      <div className="min-w-0 space-y-[var(--tone-space-1-5)] md:col-span-4">
        <div style={{ gap: "var(--tone-gap-inline)" }} className="flex flex-wrap items-center">
          <h2
            style={{ fontSize: "var(--tone-text-base)" }}
            className="font-semibold tracking-[var(--tone-tracking-heading)] text-[var(--tone-ink)]"
          >
            {title}
          </h2>
          {status && <span className="shrink-0">{status}</span>}
        </div>
        {hint && (
          <p
            style={{ fontSize: "var(--tone-text-caption)" }}
            className="tone-wrap-phrase leading-relaxed text-[var(--tone-ink-muted)]"
          >
            {hint}
          </p>
        )}
      </div>

      <div className="min-w-0 md:col-span-8">
        {surface ? (
          <div className="tone-card overflow-hidden">
            <div style={{ padding: "var(--tone-card-p)" }} className={contentClassName}>
              {children}
            </div>
            {footer && (
              <div
                style={{
                  paddingInline: "var(--tone-card-p)",
                  paddingBlock: "var(--tone-space-3)",
                  gap: "var(--tone-space-3)",
                }}
                className="flex flex-wrap items-center justify-between border-t border-[var(--tone-border-subtle)] bg-[var(--tone-bg-subtle)]"
              >
                {footer}
              </div>
            )}
          </div>
        ) : (
          <div className={contentClassName}>{children}</div>
        )}
      </div>
    </section>
  );
}
