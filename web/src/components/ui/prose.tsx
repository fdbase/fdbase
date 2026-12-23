"use client";
/* @tone-ui-primitive */

import * as React from "react";
import { toneCn } from "@/lib/tone-cn";

export interface ToneProseProps extends React.HTMLAttributes<HTMLElement> {
  children: React.ReactNode;
  as?: "div" | "article" | "section" | "main";
  size?: "sm" | "base" | "lg";
  measure?: boolean;
  className?: string;
}

/**
 * Long-form Markdown & AI response typography container.
 * Applies `.tone-prose` rhythm, CJK phrase wrapping (`.tone-wrap-phrase`),
 * semantic element support (`article` / `section` / `main` / `div`), and optional measure constraint.
 */
export const ToneProse = React.forwardRef<HTMLElement, ToneProseProps>(function ToneProse(
  { children, as: Tag = "div", size = "base", measure = true, className = "", style, ...rest },
  ref,
) {
  const sizeClass =
    size === "sm"
      ? "text-[length:var(--tone-text-caption)]"
      : size === "lg"
        ? "text-[length:var(--tone-text-lg)]"
        : "text-[length:var(--tone-text-base)]";

  return (
    <Tag
      ref={ref as React.Ref<HTMLDivElement>}
      data-slot="prose"
      data-tone-prose-size={size}
      style={{
        fontFamily: "var(--tone-font-sans)",
        ...(measure ? {} : { maxWidth: "none" }),
        ...style,
      }}
      className={toneCn(
        "tone-prose tone-wrap-phrase leading-[var(--tone-prose-leading,1.65)] text-[var(--tone-ink)]",
        sizeClass,
        className,
      )}
      {...rest}
    >
      {children}
    </Tag>
  );
});

ToneProse.displayName = "ToneProse";

export const Prose = ToneProse;
export type ProseProps = ToneProseProps;
