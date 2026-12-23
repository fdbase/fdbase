"use client";

/* @tone-ui-primitive */

import * as React from "react";

export interface ToneSettingsSectionProps {
  /** Group heading rendered cleanly above the content surface */
  title: React.ReactNode;
  /** Optional concise operational hint or policy summary */
  hint?: React.ReactNode;
  /** Optional status pill or metadata next to the section title */
  status?: React.ReactNode;
  /** Optional trailing section-level action aligned with the heading */
  action?: React.ReactNode;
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
  action,
  footer,
  surface = true,
  bordered = false,
  className = "",
  contentClassName = "",
  children,
}: ToneSettingsSectionProps) {
  return (
    <section
      data-slot="tone-settings-section"
      className={[
        "space-y-3",
        bordered ? "border-t border-[var(--tone-border-subtle)] pt-6" : "",
        className,
      ]
        .filter(Boolean)
        .join(" ")}
    >
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <div className="min-w-0 space-y-0.5">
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

        {action && <div className="flex shrink-0 flex-wrap items-center gap-2">{action}</div>}
      </div>

      <div className="min-w-0">
        {surface ? (
          <div data-slot="card" className="tone-card overflow-hidden">
            <div
              style={
                /\b(?:p|px|py|pt|pr|pb|pl)-/.test(contentClassName)
                  ? undefined
                  : { padding: "var(--tone-card-p)" }
              }
              className={contentClassName}
            >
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
