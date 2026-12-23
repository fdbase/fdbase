"use client";
/* @tone-ui-primitive */

import { Fieldset as BaseFieldset } from "@base-ui/react/fieldset";
import { Form as BaseForm } from "@base-ui/react/form";
import * as React from "react";
import { toneCn } from "@/lib/tone-cn";
import { isImeComposing } from "@/lib/tone-runtime";
import {
  ToneField,
  ToneFormErrorsContext,
  type ToneFieldProps,
  type ToneFormErrorsMap,
} from "@/components/ui/field";

export interface ToneFormProps extends Omit<React.FormHTMLAttributes<HTMLFormElement>, "onSubmit"> {
  errors?: ToneFormErrorsMap;
  validationMode?: "onSubmit" | "onBlur" | "onChange";
  onFormSubmit?: (formValues: Record<string, unknown>) => void;
  onSubmit?: React.FormEventHandler<HTMLFormElement>;
}

/**
 * Accessible form container powered by `@base-ui/react/form` with consolidated server/client validation errors.
 * Pairs seamlessly with `@tanstack/react-form` (`useToneForm` + `ToneFormField`).
 */
export const ToneForm = React.forwardRef<HTMLFormElement, ToneFormProps>(function ToneForm(
  {
    errors,
    validationMode = "onSubmit",
    onFormSubmit,
    onSubmit,
    onKeyDown,
    className = "",
    style,
    children,
    ...rest
  },
  ref,
) {
  const baseErrors = React.useMemo(() => {
    if (!errors) return undefined;
    const out: Record<string, string | string[]> = {};
    for (const [k, v] of Object.entries(errors)) {
      if (v !== undefined) out[k] = v;
    }
    return out;
  }, [errors]);
  return (
    <ToneFormErrorsContext.Provider value={errors}>
      <BaseForm
        ref={ref}
        errors={baseErrors}
        validationMode={validationMode}
        onFormSubmit={onFormSubmit ? (values) => onFormSubmit(values) : undefined}
        onSubmit={onSubmit}
        onKeyDown={(e) => {
          if (e.key === "Enter" && isImeComposing(e)) {
            e.preventDefault();
            return;
          }
          onKeyDown?.(e);
        }}
        style={{ fontFamily: "var(--tone-font-sans)", ...style }}
        className={toneCn("flex w-full min-w-0 flex-col gap-4", className)}
        {...rest}
      >
        {children}
      </BaseForm>
    </ToneFormErrorsContext.Provider>
  );
});

ToneForm.displayName = "ToneForm";

export interface ToneFieldsetProps extends React.FieldsetHTMLAttributes<HTMLFieldSetElement> {
  legend?: React.ReactNode;
  description?: React.ReactNode;
  variant?: "plain" | "card";
}

/**
 * Accessible grouped fieldset backed by `@base-ui/react/fieldset` with crisp legend and optional card surface.
 */
export const ToneFieldset = React.forwardRef<HTMLFieldSetElement, ToneFieldsetProps>(
  function ToneFieldset(
    {
      legend,
      description,
      variant = "plain",
      disabled = false,
      className = "",
      style,
      children,
      ...rest
    },
    ref,
  ) {
    return (
      <BaseFieldset.Root
        ref={ref}
        disabled={disabled}
        style={{ fontFamily: "var(--tone-font-sans)", ...style }}
        className={toneCn(
          "m-0 flex min-w-0 flex-col gap-3 border-0 p-0",
          variant === "card" &&
            "rounded-[var(--tone-radius-lg)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] p-4",
          disabled && "opacity-[var(--tone-opacity-disabled,0.45)]",
          className,
        )}
        {...rest}
      >
        {legend && (
          <BaseFieldset.Legend className="mb-0.5 text-[length:var(--tone-text-base)] font-semibold tracking-[var(--tone-tracking-heading)] text-[var(--tone-ink)]">
            {legend}
          </BaseFieldset.Legend>
        )}
        {description && (
          <p className="-mt-2 text-[length:var(--tone-text-sm)] leading-relaxed text-[var(--tone-ink-muted)]">
            {description}
          </p>
        )}
        <div className="flex min-w-0 flex-col gap-3">{children}</div>
      </BaseFieldset.Root>
    );
  },
);

ToneFieldset.displayName = "ToneFieldset";

/**
 * Extracts a human-readable validation message from TanStack Form / Standard Schema
 * (`zod`, `valibot`, `arktype`) or string error arrays.
 */
export function extractToneFieldError(
  errors: ReadonlyArray<unknown> | undefined,
): string | undefined {
  if (!errors || errors.length === 0) return undefined;
  for (const item of errors) {
    if (typeof item === "string" && item.trim().length > 0) return item;
    if (
      item &&
      typeof item === "object" &&
      "message" in item &&
      typeof (item as { message?: unknown }).message === "string"
    ) {
      const msg = (item as { message: string }).message;
      if (msg.trim().length > 0) return msg;
    }
  }
  return undefined;
}

export interface ToneTanStackFieldLike {
  name: string;
  state: {
    meta: {
      isTouched: boolean;
      errors: ReadonlyArray<unknown>;
    };
  };
}

export interface ToneFormFieldProps extends Omit<ToneFieldProps, "name" | "error"> {
  /** Field API object passed by `<form.Field>` from `@tanstack/react-form` (`useToneForm`). */
  field: ToneTanStackFieldLike;
  /** Show validation error even before the field has been blurred/touched (default `false`). */
  showUntouchedError?: boolean;
}

/**
 * Adapter component bridging a `@tanstack/react-form` (`useToneForm`) field directly into `ToneField`,
 * supporting Standard Schema (`zod` / `valibot` / `arktype`) validation issues out of the box.
 */
export function ToneFormField({
  field,
  showUntouchedError = false,
  ...fieldProps
}: ToneFormFieldProps) {
  const errorMsg =
    showUntouchedError || field.state.meta.isTouched
      ? extractToneFieldError(field.state.meta.errors)
      : undefined;
  return <ToneField name={field.name} error={errorMsg} {...fieldProps} />;
}

export const Form = ToneForm;
export const Fieldset = ToneFieldset;
export type FormProps = ToneFormProps;
export type FieldsetProps = ToneFieldsetProps;
