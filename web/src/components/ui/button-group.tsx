"use client";
/* @tone-ui-primitive */

import { LayoutGroup } from "motion/react";
import * as React from "react";
import { toneCn } from "@/lib/tone-cn";
import { ToneButtonGroupContext, type ToneButtonSize } from "@/components/ui/button";

export interface ToneButtonGroupProps extends React.HTMLAttributes<HTMLDivElement> {
  orientation?: "horizontal" | "vertical";
  attached?: boolean;
  size?: ToneButtonSize;
  disabled?: boolean;
}

function isActiveGroupItem(node: React.ReactNode): boolean {
  if (!React.isValidElement(node)) return false;
  const props = node.props as Record<string, unknown>;
  const ariaPressed = props["aria-pressed"];
  const ariaSelected = props["aria-selected"];
  const dataActive = props["data-active"];
  const dataPressed = props["data-pressed"];
  if (
    ariaPressed === true ||
    ariaPressed === "true" ||
    ariaSelected === true ||
    ariaSelected === "true" ||
    dataActive === "" ||
    dataActive === true ||
    dataActive === "true" ||
    dataPressed === "" ||
    dataPressed === true ||
    dataPressed === "true"
  ) {
    return true;
  }
  const variant = props.variant;
  return variant === "primary" || variant === "accent";
}

/**
 * Related actions sharing ONE clean opaque paper host (`attached={true}`) with crisp
 * hairline dividers and liquid active pills — or a cohesive spaced row (`attached={false}`).
 */
export const ToneButtonGroup = React.forwardRef<HTMLDivElement, ToneButtonGroupProps>(
  function ToneButtonGroup(
    {
      orientation = "horizontal",
      attached = true,
      size,
      disabled,
      className = "",
      children,
      ...rest
    },
    ref,
  ) {
    const groupId = React.useId();
    const [hoveredId, setHoveredId] = React.useState<string | null>(null);
    const isVertical = orientation === "vertical";
    const ctxValue = React.useMemo(
      () => ({
        attached,
        orientation,
        size,
        disabled,
        groupId,
        hoveredId,
        setHoveredId,
      }),
      [attached, orientation, size, disabled, groupId, hoveredId],
    );

    if (!attached) {
      return (
        <ToneButtonGroupContext.Provider value={ctxValue}>
          <div
            ref={ref}
            role="group"
            data-orientation={orientation}
            className={toneCn(
              "inline-flex gap-1.5 overflow-visible",
              isVertical ? "flex-col items-stretch" : "flex-row items-center",
              className,
            )}
            {...rest}
          >
            {children}
          </div>
        </ToneButtonGroupContext.Provider>
      );
    }

    const items = React.Children.toArray(children);

    return (
      <LayoutGroup id={groupId}>
        <ToneButtonGroupContext.Provider value={ctxValue}>
          <div
            ref={ref}
            role="group"
            data-orientation={orientation}
            data-tone-button-group="attached"
            onMouseLeave={(e) => {
              setHoveredId(null);
              rest.onMouseLeave?.(e);
            }}
            className={toneCn(
              "relative isolate inline-flex overflow-visible rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-card)] p-1 text-[var(--tone-ink)] shadow-[var(--tone-shadow-xs)]",
              isVertical ? "flex-col items-stretch" : "flex-row items-center",
              className,
            )}
            {...rest}
          >
            {items.map((child, idx) => {
              const hideDivider =
                idx > 0 && (isActiveGroupItem(items[idx - 1]) || isActiveGroupItem(child));
              return (
                <React.Fragment
                  key={React.isValidElement(child) && child.key != null ? child.key : idx}
                >
                  {idx > 0 && (
                    <span
                      aria-hidden="true"
                      className={toneCn(
                        "pointer-events-none shrink-0 bg-[var(--tone-border-strong)] transition-opacity duration-[var(--tone-dur-micro)]",
                        hideDivider ? "opacity-0" : "opacity-100",
                        isVertical ? "mx-2 my-0.5 h-px" : "mx-0.5 h-4 w-px",
                      )}
                    />
                  )}
                  {child}
                </React.Fragment>
              );
            })}
          </div>
        </ToneButtonGroupContext.Provider>
      </LayoutGroup>
    );
  },
);

ToneButtonGroup.displayName = "ToneButtonGroup";

export const ButtonGroup = ToneButtonGroup;
export type ButtonGroupProps = ToneButtonGroupProps;
