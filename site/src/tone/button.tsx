/* @tone-ui-primitive */
import * as React from "react";
import { toneCn } from "./cn";
import { mergeRefs, useToneGlassContext } from "./runtime";
import { ToneSpinner } from "./spinner";

export type ToneButtonVariant =
  | "primary"
  | "secondary"
  | "ghost"
  | "destructive"
  | "link"
  | "accent";
export type ToneButtonSize = "xs" | "sm" | "md" | "lg" | "icon" | "icon-xs" | "icon-sm" | "icon-lg";

export function getToneButtonVariantClass(
  variant: ToneButtonVariant,
  insideFloating = false,
): string {
  switch (variant) {
    case "primary":
      return "tone-pressable tone-bevel-cta border-transparent bg-[var(--tone-primary)] text-[var(--tone-ink-on-primary)] shadow-[var(--tone-bevel-primary)] hover:bg-[var(--tone-primary-hover)] active:bg-[var(--tone-primary-active)] active:shadow-[var(--tone-bevel-pressed)]";
    case "accent":
      return "tone-pressable tone-bevel-cta border-transparent bg-[var(--tone-accent-solid)] text-[var(--tone-ink-on-accent)] shadow-[var(--tone-bevel-solid)] hover:bg-[var(--tone-accent-solid-hover)] active:shadow-[var(--tone-bevel-pressed)]";
    case "secondary":
      if (insideFloating) {
        return "tone-pressable border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] text-[var(--tone-ink)] shadow-none hover:bg-[var(--tone-bg-hover)]";
      }
      return "tone-pressable border-[var(--tone-border-strong)] bg-[var(--tone-bg-surface)] text-[var(--tone-ink)] shadow-[var(--tone-shadow-xs)] hover:bg-[var(--tone-bg-hover)]";
    case "ghost":
      return "tone-pressable bg-transparent text-[var(--tone-ink-secondary)] border-transparent hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-ink)]";
    case "destructive":
      return "tone-pressable tone-bevel-cta border-transparent bg-[var(--tone-danger-solid)] text-[var(--tone-ink-on-danger)] shadow-[var(--tone-bevel-solid)] hover:bg-[var(--tone-danger-solid-hover)] active:shadow-[var(--tone-bevel-pressed)]";
    case "link":
      return "tone-link tone-color-transition bg-transparent text-[var(--tone-ink)] underline decoration-[var(--tone-border-strong)] underline-offset-4 hover:text-[var(--tone-accent-ink)] hover:decoration-[var(--tone-ink)] border-transparent px-1";
  }
}

export interface ToneButtonRenderState {
  disabled: boolean;
  loading: boolean;
  variant: ToneButtonVariant;
  size: ToneButtonSize;
}

export type ToneButtonRenderProp =
  | React.ReactElement<Record<string, unknown>>
  | ((props: Record<string, unknown>, state: ToneButtonRenderState) => React.ReactElement);

export interface ToneButtonProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ToneButtonVariant;
  size?: ToneButtonSize;
  fullWidth?: boolean;
  loading?: boolean;
  render?: ToneButtonRenderProp;
}

const SIZE_CLASS: Record<ToneButtonSize, string> = {
  xs: "h-[calc(var(--tone-control-h-sm)-4px)] px-2.5 text-[length:var(--tone-text-sm)] gap-1 rounded-[var(--tone-radius-sm)] [&_svg]:size-3",
  sm: "h-[var(--tone-control-h-sm)] px-3 text-[length:var(--tone-text-sm)] gap-1.5 rounded-[var(--tone-radius-md)] [&_svg]:size-3.5",
  md: "h-[var(--tone-control-h-md)] px-4 text-[length:var(--tone-text-caption)] gap-1.5 rounded-[var(--tone-radius-md)] [&_svg]:size-[15px]",
  lg: "h-[var(--tone-control-h-lg)] px-5 text-[length:var(--tone-text-base)] gap-2 rounded-[var(--tone-radius-md)] [&_svg]:size-[18px]",
  icon: "h-[var(--tone-control-h-md)] w-[var(--tone-control-h-md)] p-0 rounded-[var(--tone-radius-md)] [&_svg]:size-4",
  "icon-xs":
    "h-[calc(var(--tone-control-h-sm)-4px)] w-[calc(var(--tone-control-h-sm)-4px)] p-0 rounded-[var(--tone-radius-sm)] [&_svg]:size-3",
  "icon-sm":
    "h-[var(--tone-control-h-sm)] w-[var(--tone-control-h-sm)] p-0 rounded-[var(--tone-radius-md)] [&_svg]:size-3.5",
  "icon-lg":
    "h-[var(--tone-control-h-lg)] w-[var(--tone-control-h-lg)] p-0 rounded-[var(--tone-radius-md)] [&_svg]:size-[18px]",
};

export const ToneButton = React.forwardRef<HTMLButtonElement, ToneButtonProps>(function ToneButton(
  {
    variant = "primary",
    size = "md",
    fullWidth = false,
    loading = false,
    disabled = false,
    render,
    type = "button",
    className = "",
    style,
    onClick,
    children,
    ...rest
  },
  ref,
) {
  const glassCtx = useToneGlassContext();
  const isDisabled = disabled || loading;
  const isIconSize =
    size === "icon" || size === "icon-xs" || size === "icon-sm" || size === "icon-lg";

  const resolvedVariantClass = getToneButtonVariantClass(variant, glassCtx.isInsideFloating);

  const handleClick = (e: React.MouseEvent<HTMLButtonElement>) => {
    if (isDisabled) {
      e.preventDefault();
      return;
    }
    onClick?.(e);
  };

  const mergedClassName = toneCn(
    "tone-focus relative inline-flex items-center justify-center border font-medium whitespace-nowrap select-none [&_svg]:shrink-0",
    fullWidth && "w-full",
    variant !== "link" && "tone-touch-target",
    isIconSize && variant !== "link" && "tone-press-icon",
    !isIconSize && variant !== "link" && "tone-btn-optical",
    isDisabled
      ? loading
        ? "cursor-wait opacity-[var(--tone-opacity-disabled,0.45)]"
        : "cursor-not-allowed opacity-[var(--tone-opacity-disabled,0.45)]"
      : "cursor-pointer",
    SIZE_CLASS[size],
    resolvedVariantClass,
    className,
  );

  const mergedStyle: React.CSSProperties = {
    fontFamily: "var(--tone-font-sans)",
    ...style,
  };

  const content = (
    <>
      <span
        className={toneCn(
          "tone-btn-label relative z-10 inline-flex w-full min-w-0 items-center [justify-content:inherit] gap-[inherit]",
          loading && "invisible",
        )}
      >
        {children}
      </span>
      {loading && (
        <span
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 flex items-center justify-center"
        >
          <ToneSpinner
            size={
              size === "xs" || size === "icon-xs"
                ? "xs"
                : size === "lg" || size === "icon-lg"
                  ? "md"
                  : "sm"
            }
            role="presentation"
            aria-hidden="true"
            className="text-current"
          />
        </span>
      )}
    </>
  );

  if (typeof render === "function") {
    return render(
      {
        ...rest,
        ref,
        "data-tone-variant": variant,
        "data-variant": variant,
        "data-size": size,
        "data-loading": loading ? "true" : undefined,
        "data-disabled": isDisabled ? "true" : undefined,
        "aria-busy": loading || undefined,
        "aria-disabled": isDisabled || undefined,
        tabIndex: isDisabled ? -1 : rest.tabIndex,
        style: mergedStyle,
        className: mergedClassName,
        onClick: handleClick,
        children: content,
      },
      { disabled: isDisabled, loading, variant, size },
    );
  }

  if (render && React.isValidElement(render)) {
    const renderProps = render.props as Record<string, unknown>;
    const existingRef =
      (renderProps.ref as React.Ref<HTMLButtonElement> | undefined) ?? undefined;
    const isLinkLike = render.type === "a" || "href" in renderProps;
    const resolvedChildren =
      renderProps.children !== undefined ? (renderProps.children as React.ReactNode) : content;
    return React.cloneElement(render, {
      ...rest,
      ref: existingRef ? mergeRefs(ref, existingRef) : ref,
      "data-tone-variant": variant,
      "data-variant": variant,
      "data-size": size,
      "data-loading": loading ? "true" : undefined,
      "data-disabled": isDisabled ? "true" : undefined,
      "aria-busy": loading || undefined,
      "aria-disabled": isDisabled || undefined,
      ...(isDisabled ? { tabIndex: -1, ...(isLinkLike ? { href: undefined } : {}) } : {}),
      style: { ...mergedStyle, ...(renderProps.style as React.CSSProperties | undefined) },
      className: toneCn(mergedClassName, renderProps.className as string | undefined),
      onClick: (e: React.MouseEvent<HTMLButtonElement>) => {
        if (isDisabled) {
          e.preventDefault();
          e.stopPropagation();
          return;
        }
        handleClick(e);
        if (typeof renderProps.onClick === "function") {
          (renderProps.onClick as (ev: React.MouseEvent<HTMLButtonElement>) => void)(e);
        }
      },
      children: resolvedChildren,
    });
  }

  return (
    <button
      ref={ref}
      type={type}
      disabled={isDisabled}
      data-tone-variant={variant}
      data-variant={variant}
      data-size={size}
      data-loading={loading ? "true" : undefined}
      data-disabled={isDisabled ? "true" : undefined}
      aria-busy={loading || undefined}
      onClick={handleClick}
      style={mergedStyle}
      className={mergedClassName}
      {...rest}
    >
      {content}
    </button>
  );
});

ToneButton.displayName = "ToneButton";
