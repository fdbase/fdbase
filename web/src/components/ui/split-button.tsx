"use client";
/* @tone-ui-primitive */

import { Menu } from "@base-ui/react/menu";
import { Check, ChevronDown, ChevronRight } from "lucide-react";
import * as React from "react";
import { toneCn } from "@/lib/tone-cn";
import { isToneZhLocale, type ToneLocale, triggerToneSound } from "@/lib/tone-format";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { useModalStack, useToneBasePortal } from "@/lib/tone-portal";
import {
  ToneGlassSurfaceProvider,
  triggerToneHaptic,
  useToneGlassContext,
  useToneIsMobile,
  useToneLocale,
} from "@/lib/tone-runtime";
import { getToneButtonVariantClass } from "@/components/ui/button";
import { ToneKbd } from "@/components/ui/kbd";
import { ToneSheet } from "@/components/ui/sheet";
import { ToneSpinner } from "@/components/ui/spinner";

export type ToneSplitButtonVariant = "primary" | "secondary" | "destructive" | "accent";

export type ToneSplitButtonSize = "sm" | "md" | "lg";

export interface ToneSplitButtonRadioOption {
  value: string;
  label: string;
  description?: string;
  icon?: React.ReactNode;
  shortcut?: string;
  disabled?: boolean;
}

export interface ToneSplitButtonItem {
  type?: "item" | "separator" | "label" | "submenu" | "checkbox" | "radio-group";
  id?: string;
  label?: string;
  description?: string;
  icon?: React.ReactNode;
  shortcut?: string;
  destructive?: boolean;
  disabled?: boolean;
  checked?: boolean;
  onCheckedChange?: (checked: boolean) => void;
  value?: string;
  onValueChange?: (value: string) => void;
  options?: ReadonlyArray<ToneSplitButtonRadioOption>;
  onSelect?: () => void;
  children?: ReadonlyArray<ToneSplitButtonItem>;
}

export interface ToneSplitButtonProps extends Omit<
  React.HTMLAttributes<HTMLDivElement>,
  "children"
> {
  /** Primary action button label/content. */
  children: React.ReactNode;
  /** Secondary dropdown menu actions. */
  items: ReadonlyArray<ToneSplitButtonItem>;
  /** Handler invoked when clicking the primary action half. */
  onPrimaryClick?: (e: React.MouseEvent<HTMLButtonElement>) => void;
  variant?: ToneSplitButtonVariant;
  size?: ToneSplitButtonSize;
  loading?: boolean;
  disabled?: boolean;
  primaryDisabled?: boolean;
  menuDisabled?: boolean;
  align?: "start" | "end";
  side?: "bottom" | "top";
  menuAriaLabel?: string;
  /** Automatically fall back to a bottom sheet action list on mobile viewports (default `true`). */
  mobileSheet?: boolean;
  forceMobileSheet?: boolean;
  mobileTitle?: string;
  locale?: ToneLocale;
  primaryClassName?: string;
  triggerClassName?: string;
}

const SPLIT_BUTTON_RADIUS: Record<ToneSplitButtonSize, string> = {
  sm: "rounded-[var(--tone-radius-md)]",
  md: "rounded-[var(--tone-radius-md)]",
  lg: "rounded-[var(--tone-radius-md)]",
};

const SPLIT_BUTTON_PRIMARY_SIZE: Record<ToneSplitButtonSize, string> = {
  sm: "h-[var(--tone-control-h-sm)] ps-3.5 pe-3 text-[length:var(--tone-text-sm)] gap-1.5",
  md: "h-[var(--tone-control-h-md)] ps-4 pe-3.5 text-[length:var(--tone-text-caption)] gap-1.5",
  lg: "h-[var(--tone-control-h-lg)] ps-5 pe-4 text-[length:var(--tone-text-base)] gap-2",
};

const SPLIT_BUTTON_TRIGGER_SIZE: Record<ToneSplitButtonSize, string> = {
  sm: "h-[var(--tone-control-h-sm)] w-8 pe-0.5",
  md: "h-[var(--tone-control-h-md)] w-9 pe-0.5",
  lg: "h-[var(--tone-control-h-lg)] w-11 pe-0.5",
};

const SPLIT_BUTTON_SEGMENT_INTERACTION: Record<ToneSplitButtonVariant, string> = {
  primary:
    "hover:bg-[color-mix(in_srgb,var(--tone-ink-on-primary)_12%,transparent)] active:bg-[color-mix(in_srgb,var(--tone-ink-on-primary)_18%,transparent)]",
  accent:
    "hover:bg-[color-mix(in_srgb,var(--tone-ink-on-accent)_12%,transparent)] active:bg-[color-mix(in_srgb,var(--tone-ink-on-accent)_18%,transparent)]",
  secondary: "hover:bg-[var(--tone-bg-hover)] active:bg-[var(--tone-bg-active)]",
  destructive:
    "hover:bg-[color-mix(in_srgb,var(--tone-ink-on-danger)_12%,transparent)] active:bg-[color-mix(in_srgb,var(--tone-ink-on-danger)_18%,transparent)]",
};

const SPLIT_BUTTON_DIVIDER_VARIANT: Record<ToneSplitButtonVariant, string> = {
  primary: "bg-[color-mix(in_srgb,var(--tone-ink-on-primary)_24%,transparent)]",
  accent: "bg-[color-mix(in_srgb,var(--tone-ink-on-accent)_26%,transparent)]",
  secondary: "bg-[var(--tone-border)]",
  destructive: "bg-[color-mix(in_srgb,var(--tone-ink-on-danger)_26%,transparent)]",
};

function renderSplitButtonMenuItems(
  items: ReadonlyArray<ToneSplitButtonItem>,
  portal: ReturnType<typeof useToneBasePortal>,
  submenuZIndex: number | string,
): React.ReactNode {
  return items.map((item, idx) => {
    if (item.type === "separator") {
      return (
        <Menu.Separator
          key={item.id ?? `sb-sep-${idx}`}
          className="my-1 h-px bg-[var(--tone-border)]"
        />
      );
    }
    if (item.type === "label") {
      return (
        <div
          key={item.id ?? `sb-lbl-${idx}`}
          role="presentation"
          className="px-2.5 py-1 text-[length:var(--tone-text-sm)] font-medium text-[var(--tone-ink-muted)]"
        >
          {item.label}
        </div>
      );
    }
    if (item.type === "checkbox") {
      const checked = Boolean(item.checked);
      return (
        <Menu.CheckboxItem
          key={item.id ?? `sb-chk-${idx}`}
          checked={checked}
          disabled={item.disabled}
          onCheckedChange={(next) => {
            if (item.disabled) return;
            triggerToneHaptic("selection");
            triggerToneSound("tick");
            item.onCheckedChange?.(next);
            item.onSelect?.();
          }}
          className={toneCn(
            "tone-focus flex w-full items-center justify-between gap-3 rounded-[var(--tone-radius-sm)] px-2.5 py-1.5 text-start text-[length:var(--tone-text-caption)] text-[var(--tone-ink)] outline-none transition-colors duration-[var(--tone-dur-instant)] ease-[var(--tone-ease-out)] data-[highlighted]:bg-[var(--tone-bg-hover)]",
            item.disabled
              ? "cursor-not-allowed opacity-[var(--tone-opacity-disabled,0.45)]"
              : "cursor-pointer",
          )}
        >
          <span className="flex min-w-0 items-center gap-2">
            <span
              className={toneCn(
                "inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-[var(--tone-radius-sm)] border transition-colors duration-[var(--tone-dur-micro)] ease-[var(--tone-ease-out)]",
                checked
                  ? "border-[var(--tone-primary)] bg-[var(--tone-primary)] text-[var(--tone-ink-on-primary)]"
                  : "border-[var(--tone-border-control)] bg-[var(--tone-bg-input)] shadow-[var(--tone-input-trough)]",
              )}
            >
              <Menu.CheckboxItemIndicator className="inline-flex items-center justify-center">
                <Check size={11} strokeWidth={1.75} absoluteStrokeWidth />
              </Menu.CheckboxItemIndicator>
            </span>
            {item.icon && <span className="shrink-0 opacity-75">{item.icon}</span>}
            <span className="min-w-0">
              <span className="block truncate">{item.label}</span>
              {item.description && (
                <span className="block truncate text-[length:var(--tone-text-sm)] text-[var(--tone-ink-muted)]">
                  {item.description}
                </span>
              )}
            </span>
          </span>
          {item.shortcut && <ToneKbd>{item.shortcut}</ToneKbd>}
        </Menu.CheckboxItem>
      );
    }
    if (item.type === "radio-group" && item.options && item.options.length > 0) {
      return (
        <Menu.Group key={item.id ?? `sb-rg-${idx}`}>
          {item.label && (
            <Menu.GroupLabel className="px-2.5 py-1 text-[length:var(--tone-text-sm)] font-medium text-[var(--tone-ink-muted)]">
              {item.label}
            </Menu.GroupLabel>
          )}
          <Menu.RadioGroup
            value={item.value}
            onValueChange={(next) => {
              if (typeof next === "string") {
                triggerToneHaptic("selection");
                triggerToneSound("tick");
                item.onValueChange?.(next);
              }
            }}
          >
            {item.options.map((opt) => (
              <Menu.RadioItem
                key={opt.value}
                value={opt.value}
                disabled={Boolean(item.disabled || opt.disabled)}
                className={toneCn(
                  "tone-focus flex w-full items-center justify-between gap-3 rounded-[var(--tone-radius-sm)] px-2.5 py-1.5 text-start text-[length:var(--tone-text-caption)] text-[var(--tone-ink)] outline-none transition-colors duration-[var(--tone-dur-instant)] ease-[var(--tone-ease-out)] data-[highlighted]:bg-[var(--tone-bg-hover)]",
                  item.disabled || opt.disabled
                    ? "cursor-not-allowed opacity-[var(--tone-opacity-disabled,0.45)]"
                    : "cursor-pointer",
                )}
              >
                <span className="flex min-w-0 items-center gap-2">
                  <span className="inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-full border border-[var(--tone-border-control)]">
                    <Menu.RadioItemIndicator className="h-1.5 w-1.5 rounded-full bg-[var(--tone-ink)]" />
                  </span>
                  {opt.icon && <span className="shrink-0 opacity-75">{opt.icon}</span>}
                  <span className="min-w-0">
                    <span className="block truncate">{opt.label}</span>
                    {opt.description && (
                      <span className="block truncate text-[length:var(--tone-text-sm)] text-[var(--tone-ink-muted)]">
                        {opt.description}
                      </span>
                    )}
                  </span>
                </span>
                {opt.shortcut && <ToneKbd>{opt.shortcut}</ToneKbd>}
              </Menu.RadioItem>
            ))}
          </Menu.RadioGroup>
        </Menu.Group>
      );
    }
    if (item.children && item.children.length > 0) {
      return (
        <Menu.SubmenuRoot key={item.id ?? `sb-sub-${idx}`}>
          <Menu.SubmenuTrigger
            disabled={item.disabled}
            className={toneCn(
              "tone-focus flex w-full items-center justify-between gap-3 rounded-[var(--tone-radius-sm)] px-2.5 py-1.5 text-start text-[length:var(--tone-text-caption)] text-[var(--tone-ink)] outline-none transition-colors duration-[var(--tone-dur-instant)] ease-[var(--tone-ease-out)] data-[highlighted]:bg-[var(--tone-bg-hover)] data-[popup-open]:bg-[var(--tone-bg-hover)]",
              item.disabled
                ? "cursor-not-allowed opacity-[var(--tone-opacity-disabled,0.45)]"
                : "cursor-pointer",
            )}
          >
            <span className="flex min-w-0 items-center gap-2">
              {item.icon && <span className="shrink-0 opacity-75">{item.icon}</span>}
              <span className="truncate">{item.label}</span>
            </span>
            <ChevronRight
              size={13}
              strokeWidth={TONE_ICON_STROKE}
              absoluteStrokeWidth
              className="tone-rtl-flip shrink-0 text-[var(--tone-ink-faint)]"
            />
          </Menu.SubmenuTrigger>
          <Menu.Portal container={portal.container}>
            <div
              data-tone-portal-layer="true"
              {...portal.attrs}
              className={portal.className || undefined}
              style={{
                display: "contents",
                ...(portal.inlineVars as React.CSSProperties),
              }}
            >
              <Menu.Positioner
                sideOffset={4}
                alignOffset={-4}
                collisionPadding={8}
                style={{ zIndex: submenuZIndex }}
              >
                <Menu.Popup
                  data-tone-floating-popup="true"
                  data-tone-glass-host=""
                  data-tone-glass-surface="true"
                  style={{ fontFamily: "var(--tone-font-sans)" }}
                  className="tone-glass-floating tone-popup-motion relative min-w-[184px] overflow-visible rounded-[var(--tone-radius-lg)] border p-1.5 outline-none focus-visible:shadow-[var(--tone-shadow-focus)]"
                >
                  <div className="relative z-10">
                    <ToneGlassSurfaceProvider tier="floating">
                      {renderSplitButtonMenuItems(
                        item.children,
                        portal,
                        typeof submenuZIndex === "number" ? submenuZIndex + 1 : submenuZIndex,
                      )}
                    </ToneGlassSurfaceProvider>
                  </div>
                </Menu.Popup>
              </Menu.Positioner>
            </div>
          </Menu.Portal>
        </Menu.SubmenuRoot>
      );
    }
    return (
      <Menu.Item
        key={item.id ?? `sb-item-${idx}`}
        disabled={item.disabled}
        onClick={() => {
          if (item.disabled) return;
          triggerToneHaptic("selection");
          triggerToneSound("tick");
          item.onSelect?.();
        }}
        className={toneCn(
          "tone-focus flex w-full items-center justify-between gap-3 rounded-[var(--tone-radius-sm)] px-2.5 py-1.5 text-start text-[length:var(--tone-text-caption)] outline-none transition-colors duration-[var(--tone-dur-instant)] ease-[var(--tone-ease-out)]",
          item.destructive
            ? "text-[var(--tone-danger-ink)] data-[highlighted]:bg-[var(--tone-danger-soft)]"
            : "text-[var(--tone-ink)] data-[highlighted]:bg-[var(--tone-bg-hover)]",
          item.disabled
            ? "cursor-not-allowed opacity-[var(--tone-opacity-disabled,0.45)]"
            : "cursor-pointer",
        )}
      >
        <span
          className={toneCn(
            "flex min-w-0 gap-2",
            item.description ? "items-start" : "items-center",
          )}
        >
          {item.icon && (
            <span className={toneCn("shrink-0 opacity-75", item.description && "mt-0.5")}>
              {item.icon}
            </span>
          )}
          <span className="min-w-0">
            <span className="block truncate">{item.label}</span>
            {item.description && (
              <span className="block truncate text-[length:var(--tone-text-sm)] text-[var(--tone-ink-muted)]">
                {item.description}
              </span>
            )}
          </span>
        </span>
        {item.shortcut && <ToneKbd>{item.shortcut}</ToneKbd>}
      </Menu.Item>
    );
  });
}

function renderSplitButtonSheetItems(
  items: ReadonlyArray<ToneSplitButtonItem>,
  onDismiss: () => void,
  depth = 0,
): React.ReactNode {
  return items.map((item, idx) => {
    if (item.type === "separator") {
      return (
        <div
          key={item.id ?? `sbs-sep-${depth}-${idx}`}
          role="separator"
          className="my-1.5 h-px bg-[var(--tone-border)]"
        />
      );
    }
    if (item.type === "label") {
      return (
        <div
          key={item.id ?? `sbs-lbl-${depth}-${idx}`}
          className="px-3 pt-2 pb-1 text-[length:var(--tone-text-sm)] font-medium text-[var(--tone-ink-muted)]"
        >
          {item.label}
        </div>
      );
    }
    if (item.type === "checkbox") {
      const checked = Boolean(item.checked);
      return (
        <button
          key={item.id ?? `sbs-chk-${depth}-${idx}`}
          type="button"
          role="menuitemcheckbox"
          aria-checked={checked}
          disabled={item.disabled}
          onClick={() => {
            if (item.disabled) return;
            triggerToneHaptic("selection");
            triggerToneSound("tick");
            item.onCheckedChange?.(!checked);
            item.onSelect?.();
            onDismiss();
          }}
          className={toneCn(
            "tone-focus flex min-h-[44px] w-full items-center justify-between gap-3 rounded-[var(--tone-radius-md)] px-3 py-2 text-start text-[length:var(--tone-text-base)] text-[var(--tone-ink)] transition-colors duration-[var(--tone-dur-micro)] ease-[var(--tone-ease-out)] active:bg-[var(--tone-bg-hover)]",
            item.disabled
              ? "cursor-not-allowed opacity-[var(--tone-opacity-disabled,0.45)]"
              : "cursor-pointer",
          )}
        >
          <span className="flex min-w-0 items-center gap-2.5">
            <span
              className={toneCn(
                "inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-[var(--tone-radius-sm)] border transition-colors duration-[var(--tone-dur-micro)] ease-[var(--tone-ease-out)]",
                checked
                  ? "border-[var(--tone-primary)] bg-[var(--tone-primary)] text-[var(--tone-ink-on-primary)]"
                  : "border-[var(--tone-border-control)] bg-[var(--tone-bg-input)] shadow-[var(--tone-input-trough)]",
              )}
            >
              {checked && <Check size={11} strokeWidth={1.75} absoluteStrokeWidth />}
            </span>
            {item.icon && <span className="shrink-0 opacity-75">{item.icon}</span>}
            <span className="min-w-0">
              <span className="block truncate">{item.label}</span>
              {item.description && (
                <span className="block truncate text-[length:var(--tone-text-sm)] text-[var(--tone-ink-muted)]">
                  {item.description}
                </span>
              )}
            </span>
          </span>
        </button>
      );
    }
    if (item.type === "radio-group" && item.options && item.options.length > 0) {
      return (
        <div key={item.id ?? `sbs-rg-${depth}-${idx}`} className="space-y-0.5 py-0.5">
          {item.label && (
            <div className="px-3 pt-1.5 pb-0.5 text-[length:var(--tone-text-sm)] font-medium text-[var(--tone-ink-muted)]">
              {item.label}
            </div>
          )}
          {item.options.map((opt) => {
            const active = item.value === opt.value;
            const optDisabled = Boolean(item.disabled || opt.disabled);
            return (
              <button
                key={opt.value}
                type="button"
                role="menuitemradio"
                aria-checked={active}
                disabled={optDisabled}
                onClick={() => {
                  if (optDisabled) return;
                  triggerToneHaptic("selection");
                  triggerToneSound("tick");
                  item.onValueChange?.(opt.value);
                  onDismiss();
                }}
                className={toneCn(
                  "tone-focus flex min-h-[44px] w-full items-center justify-between gap-3 rounded-[var(--tone-radius-md)] px-3 py-2 text-start text-[length:var(--tone-text-base)] text-[var(--tone-ink)] transition-colors duration-[var(--tone-dur-micro)] ease-[var(--tone-ease-out)] active:bg-[var(--tone-bg-hover)]",
                  active && "bg-[var(--tone-bg-selected)] font-medium",
                  optDisabled
                    ? "cursor-not-allowed opacity-[var(--tone-opacity-disabled,0.45)]"
                    : "cursor-pointer",
                )}
              >
                <span className="flex min-w-0 items-center gap-2.5">
                  <span className="inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-full border border-[var(--tone-border-control)]">
                    {active && <span className="h-2 w-2 rounded-full bg-[var(--tone-ink)]" />}
                  </span>
                  {opt.icon && <span className="shrink-0 opacity-75">{opt.icon}</span>}
                  <span className="min-w-0">
                    <span className="block truncate">{opt.label}</span>
                    {opt.description && (
                      <span className="block truncate text-[length:var(--tone-text-sm)] text-[var(--tone-ink-muted)]">
                        {opt.description}
                      </span>
                    )}
                  </span>
                </span>
              </button>
            );
          })}
        </div>
      );
    }
    if (item.children && item.children.length > 0) {
      return (
        <div key={item.id ?? `sbs-sub-${depth}-${idx}`} className="space-y-0.5 pt-1">
          {item.label && (
            <div className="px-3 pt-1.5 pb-0.5 text-[length:var(--tone-text-sm)] font-medium text-[var(--tone-ink-muted)]">
              {item.label}
            </div>
          )}
          <div className="ps-2">
            {renderSplitButtonSheetItems(item.children, onDismiss, depth + 1)}
          </div>
        </div>
      );
    }
    return (
      <button
        key={item.id ?? `sbs-item-${depth}-${idx}`}
        type="button"
        role="menuitem"
        disabled={item.disabled}
        onClick={() => {
          if (item.disabled) return;
          triggerToneHaptic("selection");
          triggerToneSound("tick");
          item.onSelect?.();
          onDismiss();
        }}
        className={toneCn(
          "tone-focus flex min-h-[44px] w-full items-center justify-between gap-3 rounded-[var(--tone-radius-md)] px-3 py-2 text-start text-[length:var(--tone-text-base)] transition-colors duration-[var(--tone-dur-micro)] ease-[var(--tone-ease-out)] active:bg-[var(--tone-bg-hover)]",
          item.destructive
            ? "text-[var(--tone-danger-ink)] active:bg-[var(--tone-danger-soft)]"
            : "text-[var(--tone-ink)]",
          item.disabled
            ? "cursor-not-allowed opacity-[var(--tone-opacity-disabled,0.45)]"
            : "cursor-pointer",
        )}
      >
        <span className="flex min-w-0 items-center gap-2.5">
          {item.icon && <span className="shrink-0 opacity-75">{item.icon}</span>}
          <span className="min-w-0">
            <span className="block truncate">{item.label}</span>
            {item.description && (
              <span className="block truncate text-[length:var(--tone-text-sm)] text-[var(--tone-ink-muted)]">
                {item.description}
              </span>
            )}
          </span>
        </span>
      </button>
    );
  });
}

/**
 * Dual-segment split button combining a primary action and a hairline-separated overlay glass
 * secondary menu (automatically adapting to a touch-friendly bottom sheet on mobile viewports).
 */
export const ToneSplitButton = React.forwardRef<HTMLDivElement, ToneSplitButtonProps>(
  function ToneSplitButton(
    {
      children,
      items,
      onPrimaryClick,
      variant = "primary",
      size = "md",
      loading = false,
      disabled = false,
      primaryDisabled = false,
      menuDisabled = false,
      align = "end",
      side = "bottom",
      menuAriaLabel,
      mobileSheet = true,
      forceMobileSheet = false,
      mobileTitle,
      locale: localeProp,
      className = "",
      primaryClassName = "",
      triggerClassName = "",
      style,
      onPointerMove,
      onPointerDown,
      onPointerUp,
      onPointerCancel,
      onPointerLeave,
      ...rest
    },
    ref,
  ) {
    const locale = useToneLocale(localeProp);
    const isZh = isToneZhLocale(locale);
    const portal = useToneBasePortal();
    const isMobile = useToneIsMobile();
    const useSheet = forceMobileSheet || (isMobile && mobileSheet);

    const [menuOpen, setMenuOpen] = React.useState(false);

    const isPrimaryDisabled = disabled || primaryDisabled || loading;
    const isTriggerDisabled = disabled || menuDisabled || items.length === 0;

    const glassCtx = useToneGlassContext();
    const { zIndex: menuZIndex } = useModalStack(
      !isTriggerDisabled && menuOpen && !useSheet,
      undefined,
      "floating",
    );
    const shellVariantClass = getToneButtonVariantClass(variant, {
      insideFloating: glassCtx.isInsideFloating,
      shellOnly: true,
    });

    const resolvedMenuLabel = menuAriaLabel ?? (isZh ? "更多操作" : "More actions");
    const resolvedSheetTitle = mobileTitle ?? resolvedMenuLabel;

    const triggerButton = (
      <button
        type="button"
        disabled={isTriggerDisabled}
        aria-label={resolvedMenuLabel}
        aria-haspopup="menu"
        aria-expanded={menuOpen}
        onClick={
          useSheet
            ? () => {
                if (isTriggerDisabled) return;
                triggerToneHaptic("selection");
                setMenuOpen((v) => !v);
              }
            : undefined
        }
        className={toneCn(
          "tone-focus tone-pressable tone-press-icon tone-touch-target relative z-10 inline-flex shrink-0 items-center justify-center rounded-e-[var(--tone-radius-md)]",
          SPLIT_BUTTON_TRIGGER_SIZE[size],
          SPLIT_BUTTON_SEGMENT_INTERACTION[variant],
          menuOpen &&
            (variant === "primary"
              ? "bg-[color-mix(in_srgb,var(--tone-ink-on-primary)_18%,transparent)]"
              : variant === "accent"
                ? "bg-[color-mix(in_srgb,var(--tone-ink-on-accent)_18%,transparent)]"
                : variant === "destructive"
                  ? "bg-[color-mix(in_srgb,var(--tone-ink-on-danger)_18%,transparent)]"
                  : "bg-[var(--tone-bg-active)]"),
          isTriggerDisabled
            ? disabled
              ? "cursor-not-allowed"
              : "cursor-not-allowed opacity-[var(--tone-opacity-disabled,0.45)]"
            : "cursor-pointer",
          triggerClassName,
        )}
      >
        <ChevronDown
          size={size === "lg" ? 15 : 13}
          strokeWidth={TONE_ICON_STROKE}
          absoluteStrokeWidth
          className={toneCn(
            "transition-transform duration-[var(--tone-dur-control)] ease-[var(--tone-ease-out)]",
            menuOpen && "rotate-180",
          )}
        />
      </button>
    );

    return (
      <div
        ref={ref}
        role="group"
        data-variant={variant}
        onPointerMove={onPointerMove}
        onPointerDown={onPointerDown}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerCancel}
        onPointerLeave={onPointerLeave}
        style={{ fontFamily: "var(--tone-font-sans)", ...style }}
        className={toneCn(
          "relative inline-flex items-stretch overflow-visible border font-medium select-none",
          SPLIT_BUTTON_RADIUS[size],
          shellVariantClass,
          disabled && "opacity-[var(--tone-opacity-disabled,0.45)]",
          className,
        )}
        {...rest}
      >
        <span ref={portal.probeRef} style={{ display: "none" }} aria-hidden="true" />
        <button
          type="button"
          disabled={isPrimaryDisabled}
          aria-busy={loading || undefined}
          onClick={(e) => {
            if (isPrimaryDisabled) return;
            triggerToneHaptic("impact-light");
            if (variant === "primary" || variant === "accent" || variant === "destructive") {
              triggerToneSound("tick");
            }
            onPrimaryClick?.(e);
          }}
          className={toneCn(
            "tone-focus tone-pressable tone-touch-target relative z-10 inline-flex items-center justify-center rounded-s-[var(--tone-radius-md)] whitespace-nowrap",
            SPLIT_BUTTON_PRIMARY_SIZE[size],
            SPLIT_BUTTON_SEGMENT_INTERACTION[variant],
            isPrimaryDisabled
              ? disabled
                ? loading
                  ? "cursor-wait"
                  : "cursor-not-allowed"
                : loading
                  ? "cursor-wait opacity-[var(--tone-opacity-disabled,0.45)]"
                  : "cursor-not-allowed opacity-[var(--tone-opacity-disabled,0.45)]"
              : "cursor-pointer",
            primaryClassName,
          )}
        >
          <span
            className={toneCn(
              "inline-flex items-center justify-center gap-[inherit]",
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
                size={size === "lg" ? "md" : "sm"}
                role="presentation"
                aria-hidden="true"
                className="text-current"
              />
            </span>
          )}
        </button>

        <span
          aria-hidden="true"
          className={toneCn(
            "relative z-10 my-1.5 w-px shrink-0 self-stretch",
            SPLIT_BUTTON_DIVIDER_VARIANT[variant],
          )}
        />

        {useSheet ? (
          <>
            {triggerButton}
            <ToneSheet
              open={isTriggerDisabled ? false : menuOpen}
              onClose={() => setMenuOpen(false)}
              side="bottom"
              title={resolvedSheetTitle}
              locale={locale}
            >
              <div
                role="menu"
                aria-label={resolvedSheetTitle}
                onKeyDown={(e) => {
                  const targets = Array.from(
                    e.currentTarget.querySelectorAll<HTMLButtonElement>(
                      'button[role^="menuitem"]:not(:disabled)',
                    ),
                  );
                  if (targets.length === 0) return;
                  const idx = targets.indexOf(e.target as HTMLButtonElement);
                  if (e.key === "ArrowDown") {
                    e.preventDefault();
                    targets[(idx + 1) % targets.length]?.focus();
                  } else if (e.key === "ArrowUp") {
                    e.preventDefault();
                    targets[(idx - 1 + targets.length) % targets.length]?.focus();
                  } else if (e.key === "Home") {
                    e.preventDefault();
                    targets[0]?.focus();
                  } else if (e.key === "End") {
                    e.preventDefault();
                    targets[targets.length - 1]?.focus();
                  }
                }}
                className="space-y-0.5"
              >
                {renderSplitButtonSheetItems(items, () => setMenuOpen(false))}
              </div>
            </ToneSheet>
          </>
        ) : (
          <Menu.Root
            modal={false}
            open={isTriggerDisabled ? false : menuOpen}
            onOpenChange={(next) => {
              if (!isTriggerDisabled) setMenuOpen(next);
            }}
          >
            <Menu.Trigger render={triggerButton} nativeButton />
            <Menu.Portal container={portal.container}>
              <div
                data-tone-portal-layer="true"
                {...portal.attrs}
                className={portal.className || undefined}
                style={{
                  display: "contents",
                  ...(portal.inlineVars as React.CSSProperties),
                }}
              >
                <Menu.Positioner
                  side={side}
                  align={align}
                  sideOffset={6}
                  collisionPadding={8}
                  style={{ zIndex: menuZIndex }}
                >
                  <Menu.Popup
                    data-tone-floating-popup="true"
                    data-tone-glass-host=""
                    data-tone-glass-surface="true"
                    style={{ fontFamily: "var(--tone-font-sans)" }}
                    className="tone-glass-floating tone-popup-motion relative max-w-[calc(100vw-16px)] min-w-[200px] overflow-visible rounded-[var(--tone-radius-lg)] border p-1.5 outline-none focus-visible:shadow-[var(--tone-shadow-focus)]"
                  >
                    <div className="relative z-10">
                      <ToneGlassSurfaceProvider tier="floating">
                        {renderSplitButtonMenuItems(
                          items,
                          portal,
                          typeof menuZIndex === "number" ? menuZIndex + 1 : menuZIndex,
                        )}
                      </ToneGlassSurfaceProvider>
                    </div>
                  </Menu.Popup>
                </Menu.Positioner>
              </div>
            </Menu.Portal>
          </Menu.Root>
        )}
      </div>
    );
  },
);

ToneSplitButton.displayName = "ToneSplitButton";

export const SplitButton = ToneSplitButton;
export type SplitButtonVariant = ToneSplitButtonVariant;
export type SplitButtonSize = ToneSplitButtonSize;
export type SplitButtonRadioOption = ToneSplitButtonRadioOption;
export type SplitButtonItem = ToneSplitButtonItem;
export type SplitButtonProps = ToneSplitButtonProps;
