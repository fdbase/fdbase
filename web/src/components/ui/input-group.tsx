"use client";
/* @tone-ui-primitive */

import * as React from "react";
import { toneCn } from "@/lib/tone-cn";
import { useToneFieldContext, useToneFormError } from "@/components/ui/field";

const ToneInputGroupSizeContext = React.createContext<"sm" | "md" | "lg">("md");

export interface ToneInputGroupProps extends React.HTMLAttributes<HTMLDivElement> {
  size?: "sm" | "md" | "lg";
  invalid?: boolean;
  disabled?: boolean;
  name?: string;
}

/**
 * Composite input wrapper aligning leading/trailing addons, inline labels, and inputs inside a single recessed field frame.
 */
export const ToneInputGroup = React.forwardRef<HTMLDivElement, ToneInputGroupProps>(
  function ToneInputGroup(
    {
      size = "md",
      invalid: invalidProp,
      disabled: disabledProp,
      name,
      className = "",
      style,
      children,
      ...rest
    },
    ref,
  ) {
    const fieldCtx = useToneFieldContext();
    const resolvedName = name ?? fieldCtx?.name;
    const formError = useToneFormError(resolvedName);
    const invalid = Boolean(invalidProp ?? fieldCtx?.invalid ?? formError);
    const disabled = Boolean(disabledProp ?? fieldCtx?.disabled);

    return (
      <ToneInputGroupSizeContext.Provider value={size}>
        <div
          ref={ref}
          role="group"
          data-invalid={invalid ? "true" : undefined}
          data-disabled={disabled ? "true" : undefined}
          style={{ fontFamily: "var(--tone-font-sans)", ...style }}
          className={toneCn(
            "tone-field-surface relative flex w-full min-w-0 items-stretch overflow-visible rounded-[var(--tone-radius-md)]",
            "[&>[data-tone-input-root]]:relative [&>[data-tone-input-root]]:h-full [&>[data-tone-input-root]]:min-w-0 [&>[data-tone-input-root]]:flex-1 [&>[data-tone-input-root]]:space-y-0",
            "[&_[data-tone-input-root]_p[role='alert']]:absolute [&_[data-tone-input-root]_p[role='alert']]:inset-x-0 [&_[data-tone-input-root]_p[role='alert']]:top-full [&_[data-tone-input-root]_p[role='alert']]:z-10",
            "[&_input]:h-full [&_input]:min-w-0 [&_input]:flex-1 [&_input]:rounded-none [&_input]:border-0 [&_input]:bg-transparent [&_input]:bg-none [&_input]:shadow-none [&_input]:focus:shadow-none [&_input]:focus-visible:shadow-none",
            size === "sm"
              ? "h-[var(--tone-control-h-sm)]"
              : size === "lg"
                ? "h-[var(--tone-control-h-lg)]"
                : "h-[var(--tone-control-h-md)]",
            disabled && "pointer-events-none",
            className,
          )}
          {...rest}
        >
          {children}
        </div>
      </ToneInputGroupSizeContext.Provider>
    );
  },
);

ToneInputGroup.displayName = "ToneInputGroup";

export interface ToneInputGroupAddonProps extends React.HTMLAttributes<HTMLDivElement> {
  align?: "inline-start" | "inline-end";
}

export const ToneInputGroupAddon = React.forwardRef<HTMLDivElement, ToneInputGroupAddonProps>(
  function ToneInputGroupAddon({ align = "inline-start", className = "", children, ...rest }, ref) {
    const size = React.useContext(ToneInputGroupSizeContext);
    return (
      <div
        ref={ref}
        data-align={align}
        className={toneCn(
          "inline-flex shrink-0 items-center gap-1.5 bg-[var(--tone-bg-subtle)] text-[var(--tone-ink-muted)] select-none",
          size === "sm"
            ? "px-2 text-[length:var(--tone-text-xs)]"
            : size === "lg"
              ? "px-3 text-[length:var(--tone-text-caption)]"
              : "px-2.5 text-[length:var(--tone-text-sm)]",
          align === "inline-start"
            ? "rounded-s-[calc(var(--tone-radius-md)-1px)] border-e border-[var(--tone-border)]"
            : "rounded-e-[calc(var(--tone-radius-md)-1px)] border-s border-[var(--tone-border)]",
          className,
        )}
        {...rest}
      >
        {children}
      </div>
    );
  },
);

ToneInputGroupAddon.displayName = "ToneInputGroupAddon";

export interface ToneInputGroupTextProps extends React.HTMLAttributes<HTMLSpanElement> {}

export const ToneInputGroupText = React.forwardRef<HTMLSpanElement, ToneInputGroupTextProps>(
  function ToneInputGroupText({ className = "", children, ...rest }, ref) {
    return (
      <span
        ref={ref}
        className={toneCn(
          "inline-flex items-center gap-1 text-[length:inherit] font-medium whitespace-nowrap text-[var(--tone-ink-muted)]",
          className,
        )}
        {...rest}
      >
        {children}
      </span>
    );
  },
);

ToneInputGroupText.displayName = "ToneInputGroupText";

export interface ToneInputGroupButtonProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {}

export const ToneInputGroupButton = React.forwardRef<HTMLButtonElement, ToneInputGroupButtonProps>(
  function ToneInputGroupButton({ type = "button", className = "", children, ...rest }, ref) {
    const size = React.useContext(ToneInputGroupSizeContext);
    return (
      <button
        ref={ref}
        type={type}
        className={toneCn(
          "tone-focus tone-pressable inline-flex shrink-0 cursor-pointer items-center justify-center gap-1.5 border-s border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] font-medium whitespace-nowrap text-[var(--tone-ink-secondary)] first:rounded-s-[calc(var(--tone-radius-md)-1px)] first:border-e first:border-s-0 last:rounded-e-[calc(var(--tone-radius-md)-1px)] hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-ink)] disabled:cursor-not-allowed disabled:opacity-[var(--tone-opacity-disabled,0.45)]",
          size === "sm"
            ? "px-2.5 text-[length:var(--tone-text-xs)]"
            : size === "lg"
              ? "px-3.5 text-[length:var(--tone-text-caption)]"
              : "px-3 text-[length:var(--tone-text-sm)]",
          className,
        )}
        {...rest}
      >
        {children}
      </button>
    );
  },
);

ToneInputGroupButton.displayName = "ToneInputGroupButton";

export const InputGroup = ToneInputGroup;
export const InputGroupAddon = ToneInputGroupAddon;
export const InputGroupText = ToneInputGroupText;
export const InputGroupButton = ToneInputGroupButton;
export type InputGroupProps = ToneInputGroupProps;
export type InputGroupAddonProps = ToneInputGroupAddonProps;
export type InputGroupTextProps = ToneInputGroupTextProps;
export type InputGroupButtonProps = ToneInputGroupButtonProps;
