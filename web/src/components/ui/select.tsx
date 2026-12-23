"use client";
/* @tone-ui-primitive */
import { Select as BaseSelect } from "@base-ui/react/select";
import { AlertCircle, Check, ChevronDown, X } from "lucide-react";
import * as React from "react";
import { toneCn } from "@/lib/tone-cn";
import { isToneZhLocale, type ToneLocale } from "@/lib/tone-format";
import { useModalStack, useToneBasePortal } from "@/lib/tone-portal";
import {
  isImeComposing,
  mergeRefs,
  ToneGlassSurfaceProvider,
  useToneIsMobile,
  useToneLocale,
} from "@/lib/tone-runtime";
import { useToneFieldContext, useToneFormError } from "@/components/ui/field";
import { ToneCollapse } from "@/components/ui/presence";
import { ToneSheet } from "@/components/ui/sheet";

export interface ToneSelectOption {
  value: string;
  label: string;
  group?: string;
  icon?: React.ReactNode;
  description?: string;
  disabled?: boolean;
}

export interface ToneSelectProps {
  value?: string;
  defaultValue?: string;
  onValueChange?: (val: string) => void;
  defaultOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
  options: ReadonlyArray<ToneSelectOption>;
  placeholder?: string;
  emptyText?: string;
  clearable?: boolean;
  disabled?: boolean;
  size?: "sm" | "md" | "lg";
  ariaLabel?: string;
  "aria-label"?: string;
  mobileSheet?: boolean;
  mobileTitle?: string;
  forceMobileSheet?: boolean;
  id?: string;
  name?: string;
  required?: boolean;
  error?: string | boolean | null;
  locale?: ToneLocale;
  "aria-invalid"?: React.AriaAttributes["aria-invalid"];
  "aria-describedby"?: string;
  "aria-labelledby"?: string;
  "aria-required"?: React.AriaAttributes["aria-required"];
  className?: string;
}

export const ToneSelect = React.forwardRef<HTMLButtonElement, ToneSelectProps>(function ToneSelect(
  {
    value: controlledValue,
    defaultValue = "",
    onValueChange,
    defaultOpen = false,
    onOpenChange,
    options,
    placeholder,
    emptyText,
    clearable = false,
    disabled: disabledProp,
    size = "md",
    ariaLabel,
    "aria-label": ariaLabelKebab,
    mobileSheet = true,
    mobileTitle,
    forceMobileSheet = false,
    id: idProp,
    name,
    required: requiredProp,
    error,
    locale: localeProp,
    "aria-invalid": ariaInvalidProp,
    "aria-describedby": ariaDescribedbyProp,
    "aria-labelledby": ariaLabelledbyProp,
    "aria-required": ariaRequiredProp,
    className = "",
  },
  forwardedRef,
) {
  const locale = useToneLocale(localeProp);
  const isZh = isToneZhLocale(locale);
  const fieldCtx = useToneFieldContext();
  const resolvedName = name ?? fieldCtx?.name;
  const formError = useToneFormError(resolvedName);
  const effectiveId = idProp ?? fieldCtx?.controlId;
  const effectiveDisabled = Boolean(disabledProp ?? fieldCtx?.disabled);
  const effectiveRequired = Boolean(requiredProp ?? fieldCtx?.required);
  const inheritedError = fieldCtx ? null : formError;
  const resolvedPlaceholder = placeholder ?? (isZh ? "请选择..." : "Select...");
  const explicitAriaLabel = ariaLabelKebab ?? ariaLabel;
  const resolvedLabelledBy =
    ariaLabelledbyProp ?? (!explicitAriaLabel ? fieldCtx?.labelId : undefined);
  const resolvedAriaLabel =
    explicitAriaLabel ??
    (resolvedLabelledBy || fieldCtx?.hasLabel ? undefined : isZh ? "选择选项" : "Select option");

  const [uncontrolledValue, setUncontrolledValue] = React.useState(defaultValue);
  const isControlled = controlledValue !== undefined;
  const value = isControlled ? controlledValue : uncontrolledValue;
  const handleSelectValue = React.useCallback(
    (next: string) => {
      if (!isControlled) setUncontrolledValue(next);
      onValueChange?.(next);
    },
    [isControlled, onValueChange],
  );

  const [open, setOpenState] = React.useState(Boolean(defaultOpen));
  const openRef = React.useRef(open);
  openRef.current = open;
  const setOpen = React.useCallback(
    (next: boolean | ((prev: boolean) => boolean)) => {
      const resolved = typeof next === "function" ? next(openRef.current) : next;
      if (resolved === openRef.current) return;
      openRef.current = resolved;
      setOpenState(resolved);
      onOpenChange?.(resolved);
    },
    [onOpenChange],
  );
  const triggerRef = React.useRef<HTMLButtonElement | null>(null);
  const listboxId = React.useId();
  const errorId = React.useId();
  const isMobile = useToneIsMobile();
  const useSheet = forceMobileSheet || (isMobile && mobileSheet);
  const portal = useToneBasePortal(triggerRef);
  const { zIndex: popupZIndex } = useModalStack(open && !useSheet, undefined, "floating");
  const [sheetActiveIdx, setSheetActiveIdx] = React.useState(0);
  const sheetOptRefs = React.useRef<Array<HTMLButtonElement | null>>([]);

  const isAriaInvalid = ariaInvalidProp === true || ariaInvalidProp === "true";
  const hasError =
    Boolean(error) || isAriaInvalid || Boolean(fieldCtx?.invalid) || Boolean(inheritedError);
  const errorMessage =
    typeof error === "string" && error.length > 0 ? error : error === false ? null : inheritedError;
  const showInlineError = Boolean(errorMessage && !fieldCtx?.errorMessage);
  const lastErrorRef = React.useRef<string | null>(errorMessage ?? null);
  if (showInlineError && errorMessage) {
    lastErrorRef.current = errorMessage;
  }
  const renderedError = showInlineError ? errorMessage : lastErrorRef.current;
  const describedBy =
    [
      ariaDescribedbyProp,
      fieldCtx?.descriptionId,
      fieldCtx?.errorId,
      errorMessage ? errorId : undefined,
    ]
      .filter(Boolean)
      .join(" ") || undefined;

  const closeMenu = React.useCallback(() => setOpen(false), [setOpen]);
  const selected = options.find((o) => o.value === value);

  const groups = React.useMemo(() => {
    const map = new Map<string, ToneSelectOption[]>();
    for (const opt of options) {
      const g = opt.group ?? "";
      const list = map.get(g) ?? [];
      list.push(opt);
      map.set(g, list);
    }
    return Array.from(map.entries());
  }, [options]);

  const flatSheetOptions = React.useMemo(
    () => groups.flatMap(([, groupOpts]) => groupOpts),
    [groups],
  );

  React.useEffect(() => {
    if (!open || !useSheet) return;
    const selectedIdx = flatSheetOptions.findIndex((o) => o.value === value && !o.disabled);
    const firstEnabledIdx = flatSheetOptions.findIndex((o) => !o.disabled);
    setSheetActiveIdx(selectedIdx >= 0 ? selectedIdx : Math.max(0, firstEnabledIdx));
  }, [open, useSheet, flatSheetOptions, value]);

  const handleSheetListboxKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (isImeComposing(e)) return;
    const enabledIndices = flatSheetOptions
      .map((o, idx) => (o.disabled ? -1 : idx))
      .filter((idx) => idx >= 0);
    if (enabledIndices.length === 0) return;

    const currentPos = enabledIndices.indexOf(sheetActiveIdx);
    let nextIdx: number | null = null;
    if (e.key === "ArrowDown") {
      nextIdx = enabledIndices[(currentPos + 1) % enabledIndices.length] ?? enabledIndices[0]!;
    } else if (e.key === "ArrowUp") {
      nextIdx =
        enabledIndices[(currentPos - 1 + enabledIndices.length) % enabledIndices.length] ??
        enabledIndices[enabledIndices.length - 1]!;
    } else if (e.key === "Home") {
      nextIdx = enabledIndices[0]!;
    } else if (e.key === "End") {
      nextIdx = enabledIndices[enabledIndices.length - 1]!;
    } else if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      const targetOpt = flatSheetOptions[sheetActiveIdx];
      if (targetOpt && !targetOpt.disabled) {
        handleSelectValue(targetOpt.value);
        setOpen(false);
      }
      return;
    } else if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
      const ch = e.key.toLowerCase();
      const start = sheetActiveIdx >= 0 ? sheetActiveIdx + 1 : 0;
      const ordered = [
        ...enabledIndices.filter((i) => i >= start),
        ...enabledIndices.filter((i) => i < start),
      ];
      const hit = ordered.find((i) => flatSheetOptions[i]?.label.toLowerCase().startsWith(ch));
      if (hit !== undefined) nextIdx = hit;
    }

    if (nextIdx !== null) {
      e.preventDefault();
      setSheetActiveIdx(nextIdx);
      sheetOptRefs.current[nextIdx]?.scrollIntoView?.({ block: "nearest" });
    }
  };

  const activeSheetOptId =
    flatSheetOptions[sheetActiveIdx] && !flatSheetOptions[sheetActiveIdx]?.disabled
      ? `${listboxId}-opt-${sheetActiveIdx}`
      : undefined;

  const sheetTitle = mobileTitle ?? explicitAriaLabel ?? resolvedPlaceholder;
  const triggerClassName = toneCn(
    "tone-input-focus tone-field-surface relative flex w-full items-center justify-between gap-2 overflow-visible rounded-[var(--tone-radius-md)]",
    !effectiveDisabled && "tone-touch-target",
    size === "sm"
      ? "h-[var(--tone-control-h-sm)] px-3 text-[length:max(16px,var(--tone-text-sm))] sm:text-[length:var(--tone-text-sm)]"
      : size === "lg"
        ? "h-[var(--tone-control-h-lg)] px-3.5 text-[length:max(16px,var(--tone-text-base))] sm:text-[length:var(--tone-text-base)]"
        : "h-[var(--tone-control-h-md)] px-3.5 text-[length:max(16px,var(--tone-text-caption))] sm:text-[length:var(--tone-text-caption)]",
    effectiveDisabled ? "cursor-not-allowed" : "cursor-pointer",
  );

  const resolvedEmptyText = emptyText ?? (isZh ? "暂无选项" : "No options");
  const showClear = Boolean(clearable && selected && !effectiveDisabled);

  const triggerInner = (
    <>
      <span
        className={toneCn(
          "flex min-w-0 items-center gap-2 truncate",
          selected ? "text-[var(--tone-ink)]" : "text-[var(--tone-ink-faint)]",
        )}
      >
        {selected?.icon && <span className="inline-flex shrink-0">{selected.icon}</span>}
        <span className="truncate">{selected ? selected.label : resolvedPlaceholder}</span>
      </span>
      <ChevronDown
        size={14}
        strokeWidth={1.5}
        absoluteStrokeWidth
        className={`shrink-0 text-[var(--tone-ink-muted)] transition-transform duration-[var(--tone-dur-control)] ease-[var(--tone-ease-out)] ${
          open ? "rotate-180" : ""
        }`}
      />
    </>
  );

  const clearButtonNode = showClear ? (
    <button
      type="button"
      aria-label={isZh ? "清除选择" : "Clear selection"}
      onClick={(e) => {
        e.stopPropagation();
        if (effectiveDisabled) return;
        handleSelectValue("");
      }}
      className="tone-focus inline-flex h-5 w-5 shrink-0 cursor-pointer items-center justify-center rounded-[var(--tone-radius-sm)] text-[var(--tone-ink-faint)] transition-colors duration-[var(--tone-dur-instant)] ease-[var(--tone-ease-out)] hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-ink)] [@media(hover:none),(pointer:coarse)]:h-9 [@media(hover:none),(pointer:coarse)]:w-9"
    >
      <X size={12} strokeWidth={1.5} absoluteStrokeWidth />
    </button>
  ) : null;

  return (
    <div className={toneCn("relative block w-full min-w-0", className)}>
      {resolvedName && (
        <input
          type="hidden"
          name={resolvedName}
          value={value}
          disabled={effectiveDisabled}
          required={effectiveRequired}
        />
      )}

      {useSheet ? (
        <>
          <div className="relative flex w-full min-w-0 items-center">
            <button
              ref={mergeRefs(triggerRef, forwardedRef)}
              id={effectiveId}
              type="button"
              role="combobox"
              aria-expanded={open}
              aria-haspopup="dialog"
              aria-controls={open ? listboxId : undefined}
              aria-label={resolvedAriaLabel}
              aria-labelledby={resolvedLabelledBy}
              aria-describedby={describedBy}
              aria-invalid={hasError ? true : ariaInvalidProp}
              aria-required={effectiveRequired || ariaRequiredProp || undefined}
              data-invalid={hasError ? "true" : undefined}
              data-disabled={effectiveDisabled ? "true" : undefined}
              disabled={effectiveDisabled}
              onClick={() => {
                if (!effectiveDisabled) setOpen((v) => !v);
              }}
              style={{ fontFamily: "var(--tone-font-sans)" }}
              className={toneCn(triggerClassName, showClear && "pe-10")}
            >
              {triggerInner}
            </button>
            {clearButtonNode && (
              <span className="absolute end-8 z-10 inline-flex items-center">
                {clearButtonNode}
              </span>
            )}
          </div>

          <ToneSheet
            open={open}
            onClose={closeMenu}
            side="bottom"
            title={sheetTitle}
            locale={locale}
          >
            <div
              id={listboxId}
              role="listbox"
              tabIndex={0}
              aria-label={sheetTitle}
              aria-activedescendant={activeSheetOptId}
              onKeyDown={handleSheetListboxKeyDown}
              className="tone-focus space-y-2 rounded-[var(--tone-radius-md)] outline-none"
            >
              {flatSheetOptions.length === 0 ? (
                <div className="py-6 text-center text-[length:var(--tone-text-sm)] text-[var(--tone-ink-muted)]">
                  {resolvedEmptyText}
                </div>
              ) : (
                (() => {
                  let runningIdx = 0;
                  return groups.map(([groupName, groupOpts]) => (
                    <div key={groupName || "__default"} className="space-y-1">
                      {groupName && (
                        <div className="px-2 pt-1 pb-0.5 text-[length:var(--tone-text-sm)] font-medium text-[var(--tone-ink-muted)]">
                          {groupName}
                        </div>
                      )}
                      {groupOpts.map((opt) => {
                        const flatIdx = runningIdx;
                        runningIdx += 1;
                        const isSelected = opt.value === value;
                        const isActive = flatIdx === sheetActiveIdx && !opt.disabled;
                        return (
                          <button
                            key={opt.value}
                            id={`${listboxId}-opt-${flatIdx}`}
                            ref={(el) => {
                              sheetOptRefs.current[flatIdx] = el;
                            }}
                            type="button"
                            role="option"
                            tabIndex={-1}
                            aria-selected={isSelected}
                            disabled={opt.disabled}
                            onMouseEnter={() => {
                              if (!opt.disabled) setSheetActiveIdx(flatIdx);
                            }}
                            onClick={() => {
                              if (opt.disabled) return;
                              handleSelectValue(opt.value);
                              setOpen(false);
                            }}
                            className={toneCn(
                              "tone-focus flex min-h-[44px] w-full items-center justify-between gap-3 rounded-[var(--tone-radius-md)] px-3.5 py-2.5 text-start text-[length:var(--tone-text-base)] transition-colors duration-[var(--tone-dur-instant)] ease-[var(--tone-ease-out)]",
                              isSelected
                                ? "bg-[var(--tone-bg-selected)] font-semibold text-[var(--tone-ink)]"
                                : isActive
                                  ? "bg-[var(--tone-bg-hover)] text-[var(--tone-ink)]"
                                  : "text-[var(--tone-ink-secondary)] active:bg-[var(--tone-bg-hover)]",
                              opt.disabled
                                ? "cursor-not-allowed opacity-[var(--tone-opacity-disabled,0.45)]"
                                : "cursor-pointer",
                            )}
                          >
                            <span className="flex min-w-0 items-center gap-2.5">
                              {opt.icon && <span className="inline-flex shrink-0">{opt.icon}</span>}
                              <span className="min-w-0">
                                <span className="block truncate">{opt.label}</span>
                                {opt.description && (
                                  <span className="block truncate text-[length:var(--tone-text-sm)] font-normal text-[var(--tone-ink-muted)]">
                                    {opt.description}
                                  </span>
                                )}
                              </span>
                            </span>
                            {isSelected && (
                              <Check
                                size={16}
                                className="shrink-0 text-[var(--tone-ink)]"
                                strokeWidth={1.5}
                                absoluteStrokeWidth
                              />
                            )}
                          </button>
                        );
                      })}
                    </div>
                  ));
                })()
              )}
            </div>
          </ToneSheet>
        </>
      ) : (
        <>
          <span ref={portal.probeRef} style={{ display: "none" }} aria-hidden="true" />
          <BaseSelect.Root
            value={value || null}
            onValueChange={(next) => {
              if (typeof next === "string") handleSelectValue(next);
            }}
            open={open}
            onOpenChange={(next) => setOpen(next)}
            disabled={effectiveDisabled}
            modal={false}
          >
            <div className="relative flex w-full min-w-0 items-center">
              <BaseSelect.Trigger
                ref={mergeRefs(triggerRef, forwardedRef)}
                id={effectiveId}
                aria-controls={open ? listboxId : undefined}
                data-invalid={hasError ? "true" : undefined}
                data-disabled={effectiveDisabled ? "true" : undefined}
                aria-label={resolvedAriaLabel}
                aria-labelledby={resolvedLabelledBy}
                aria-describedby={describedBy}
                aria-invalid={hasError ? true : ariaInvalidProp}
                aria-required={effectiveRequired || ariaRequiredProp || undefined}
                style={{ fontFamily: "var(--tone-font-sans)" }}
                className={toneCn(triggerClassName, showClear && "pe-10")}
              >
                {triggerInner}
              </BaseSelect.Trigger>
              {clearButtonNode && (
                <span className="absolute end-8 z-10 inline-flex items-center">
                  {clearButtonNode}
                </span>
              )}
            </div>
            <BaseSelect.Portal container={portal.container}>
              <div
                data-tone-portal-layer="true"
                {...portal.attrs}
                className={portal.className || undefined}
                style={{
                  display: "contents",
                  ...(portal.inlineVars as React.CSSProperties),
                }}
              >
                <BaseSelect.Positioner
                  side="bottom"
                  align="start"
                  sideOffset={6}
                  alignItemWithTrigger={false}
                  collisionPadding={8}
                  style={{ zIndex: popupZIndex }}
                >
                  <BaseSelect.Popup
                    id={listboxId}
                    data-tone-floating-popup="true"
                    data-tone-glass-host=""
                    data-tone-glass-surface="true"
                    style={{
                      fontFamily: "var(--tone-font-sans)",
                      minWidth: "var(--anchor-width, 168px)",
                    }}
                    className="tone-glass-floating tone-popup-motion relative max-w-[calc(100vw-16px)] min-w-[168px] overflow-visible rounded-[var(--tone-radius-lg)] border outline-none focus-visible:shadow-[var(--tone-shadow-focus)]"
                  >
                    <div className="tone-scrollbar relative z-10 max-h-[min(15rem,var(--available-height,15rem))] overflow-y-auto rounded-[inherit] p-1.5">
                      <ToneGlassSurfaceProvider tier="floating">
                        {options.length === 0 ? (
                          <div className="py-5 text-center text-[length:var(--tone-text-sm)] text-[var(--tone-ink-muted)]">
                            {resolvedEmptyText}
                          </div>
                        ) : (
                          <BaseSelect.List
                            aria-label={resolvedAriaLabel ?? (isZh ? "选项" : "Options")}
                          >
                            {groups.map(([groupName, groupOpts]) => (
                              <BaseSelect.Group
                                key={groupName || "__default"}
                                className="mb-1 last:mb-0"
                              >
                                {groupName && (
                                  <BaseSelect.GroupLabel className="px-2 py-1 text-[length:var(--tone-text-sm)] font-medium text-[var(--tone-ink-muted)]">
                                    {groupName}
                                  </BaseSelect.GroupLabel>
                                )}
                                {groupOpts.map((opt) => (
                                  <BaseSelect.Item
                                    key={opt.value}
                                    value={opt.value}
                                    disabled={opt.disabled}
                                    className={toneCn(
                                      "tone-focus flex w-full items-center justify-between gap-2 rounded-[var(--tone-radius-md)] px-2.5 py-1.5 text-start text-[length:var(--tone-text-caption)] text-[var(--tone-ink-secondary)] outline-none transition-colors duration-[var(--tone-dur-instant)] ease-[var(--tone-ease-out)] data-[highlighted]:bg-[var(--tone-bg-hover)] data-[selected]:font-medium data-[selected]:text-[var(--tone-ink)]",
                                      opt.disabled
                                        ? "cursor-not-allowed opacity-[var(--tone-opacity-disabled,0.45)]"
                                        : "cursor-pointer",
                                    )}
                                  >
                                    <span className="flex min-w-0 items-center gap-2">
                                      {opt.icon && (
                                        <span className="inline-flex shrink-0">{opt.icon}</span>
                                      )}
                                      <span className="min-w-0">
                                        <BaseSelect.ItemText className="block truncate">
                                          {opt.label}
                                        </BaseSelect.ItemText>
                                        {opt.description && (
                                          <span className="block truncate text-[length:var(--tone-text-sm)] font-normal text-[var(--tone-ink-muted)]">
                                            {opt.description}
                                          </span>
                                        )}
                                      </span>
                                    </span>
                                    <BaseSelect.ItemIndicator className="inline-flex shrink-0 text-[var(--tone-ink)]">
                                      <Check size={14} strokeWidth={1.5} absoluteStrokeWidth />
                                    </BaseSelect.ItemIndicator>
                                  </BaseSelect.Item>
                                ))}
                              </BaseSelect.Group>
                            ))}
                          </BaseSelect.List>
                        )}
                      </ToneGlassSurfaceProvider>
                    </div>
                  </BaseSelect.Popup>
                </BaseSelect.Positioner>
              </div>
            </BaseSelect.Portal>
          </BaseSelect.Root>
        </>
      )}

      <ToneCollapse open={showInlineError} unmountOnExit>
        {renderedError && (
          <p
            id={errorId}
            role="alert"
            className="flex items-center gap-1.5 pt-1 text-[length:var(--tone-text-sm)] font-medium text-[var(--tone-danger-ink)]"
          >
            <AlertCircle size={12} strokeWidth={1.5} absoluteStrokeWidth className="shrink-0" />
            <span>{renderedError}</span>
          </p>
        )}
      </ToneCollapse>
    </div>
  );
});

export const Select = ToneSelect;
export type SelectOption = ToneSelectOption;
export type SelectProps = ToneSelectProps;
