"use client";
/* @tone-ui-primitive */
import { Menu } from "@base-ui/react/menu";
import { Popover as BasePopover } from "@base-ui/react/popover";
import { Check, ChevronDown, Globe, Search } from "lucide-react";
import { m as motion } from "motion/react";
import * as React from "react";
import { toneCn } from "@/lib/tone-cn";
import { resolveToneLocaleDirection, type ToneLocale } from "@/lib/tone-format";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { resolveToneTransition, TONE_SPRING_SNAPPY } from "@/lib/tone-motion";
import { useModalStack, useToneBasePortal } from "@/lib/tone-portal";
import {
  mergeRefs,
  ToneGlassSurfaceProvider,
  triggerToneHaptic,
  useToneLocale,
  useToneMotionMode,
} from "@/lib/tone-runtime";
import { ToneDialog } from "@/components/ui/dialog";
import { ToneInput } from "@/components/ui/input";

export interface ToneLocaleOption {
  /** Canonical locale code (e.g. `"en"`, `"zh"`, `"ja"`, `"ar"`). */
  value: string;
  /** Native endonym displayed in its own script (e.g. `"English"`, `"简体中文"`, `"日本語"`). */
  label: string;
  /** Native script glyph anchor shown in the leading keycap tile (e.g. `"简"`, `"Aa"`, `"あ"`, `"한"`, `"ع"`). */
  glyph?: string;
  /** Optional subtle secondary label (e.g. localized exonym), shown only when `showSubtitle` is enabled. */
  subtitle?: string;
  /** Optional compact code for ghost/segmented triggers (e.g. `"EN"`, `"中"`). Defaults to uppercased `value`. */
  shortLabel?: string;
  /** BCP-47 language tag for `lang` attribute (defaults to `value`). */
  htmlLang?: string;
  /** Text direction for the endonym (auto-inferred from `value` when omitted). */
  dir?: "ltr" | "rtl";
  /** Extra search terms matched only when `searchable` is enabled. */
  keywords?: readonly string[];
  /** Disable selection of an unavailable locale. */
  disabled?: boolean;
}

export const TONE_COMMON_LOCALES: readonly ToneLocaleOption[] = [
  {
    value: "en",
    label: "English",
    glyph: "Aa",
    subtitle: "English",
    shortLabel: "EN",
    htmlLang: "en",
    dir: "ltr",
  },
  {
    value: "zh",
    label: "简体中文",
    glyph: "简",
    subtitle: "Chinese",
    shortLabel: "中",
    htmlLang: "zh-CN",
    dir: "ltr",
  },
  {
    value: "zh-tw",
    label: "繁體中文",
    glyph: "繁",
    subtitle: "Traditional",
    shortLabel: "繁",
    htmlLang: "zh-Hant",
    dir: "ltr",
  },
  {
    value: "ja",
    label: "日本語",
    glyph: "あ",
    subtitle: "Japanese",
    shortLabel: "JA",
    htmlLang: "ja",
    dir: "ltr",
  },
  {
    value: "ko",
    label: "한국어",
    glyph: "한",
    subtitle: "Korean",
    shortLabel: "KO",
    htmlLang: "ko",
    dir: "ltr",
  },
  {
    value: "fr",
    label: "Français",
    glyph: "É",
    subtitle: "French",
    shortLabel: "FR",
    htmlLang: "fr",
    dir: "ltr",
  },
  {
    value: "de",
    label: "Deutsch",
    glyph: "ß",
    subtitle: "German",
    shortLabel: "DE",
    htmlLang: "de",
    dir: "ltr",
  },
  {
    value: "es",
    label: "Español",
    glyph: "Ñ",
    subtitle: "Spanish",
    shortLabel: "ES",
    htmlLang: "es",
    dir: "ltr",
  },
  {
    value: "pt",
    label: "Português",
    glyph: "Ã",
    subtitle: "Portuguese",
    shortLabel: "PT",
    htmlLang: "pt",
    dir: "ltr",
  },
  {
    value: "ar",
    label: "العربية",
    glyph: "ع",
    subtitle: "Arabic",
    shortLabel: "AR",
    htmlLang: "ar",
    dir: "rtl",
  },
];

const DEFAULT_SCRIPT_GLYPHS: Readonly<Record<string, string>> = Object.fromEntries(
  TONE_COMMON_LOCALES.map((item) => [item.value, item.glyph ?? item.shortLabel ?? ""]),
);

export type ToneLocaleSwitcherVariant =
  | "outline"
  | "ghost"
  | "icon"
  | "glyph"
  | "segmented"
  | "inline";

export type ToneLocaleSwitcherPresentation = "dialog" | "popover" | "menu";
export type ToneLocaleTriggerDisplay = "auto" | "name" | "short" | "glyph" | "icon";

export interface ToneLocaleSwitcherProps {
  /** Locale options to display. Defaults to `TONE_COMMON_LOCALES`. */
  locales?: ReadonlyArray<ToneLocaleOption>;
  /** Controlled active locale value. */
  value?: string;
  /** Initial uncontrolled locale value. */
  defaultValue?: string;
  /** Callback fired when the user picks a locale. */
  onValueChange?: (value: string) => void;
  /**
   * Trigger / surface form:
   * - `"outline"`: bordered button with native name
   * - `"ghost"`: quiet toolbar button with compact short code
   * - `"icon"`: compact 32px Globe icon button
   * - `"glyph"`: tactile monochrome script-glyph keycap button (`简` / `Aa` / `あ`)
   * - `"segmented"`: inline spring-gliding pill switcher (direct switch + overflow popover if > 3 locales)
   * - `"inline"`: embedded tile grid for settings or mobile drawers
   */
  variant?: ToneLocaleSwitcherVariant;
  /**
   * Overlay surface when clicked:
   * - `"dialog"`: centered floating glass modal (default)
   * - `"popover"`: anchored non-modal dropdown card right next to the trigger (zero scrim)
   * - `"menu"`: compact single-column Base UI dropdown menu with built-in typeahead
   */
  presentation?: ToneLocaleSwitcherPresentation;
  /** Grid column count for `"dialog"`, `"popover"`, and `"inline"` surfaces (`"auto"` picks 2 cols up to 10 items, 3 cols above 10). */
  columns?: "auto" | 1 | 2 | 3;
  /** Trigger label display (`"auto"` adapts to `variant`). */
  triggerDisplay?: ToneLocaleTriggerDisplay;
  /** Show leading monochrome native script glyph keycaps (`简`, `Aa`, `あ`, `한`, `ع`). Defaults to `true`. */
  showGlyph?: boolean;
  /** Show optional secondary subtitle under native endonym when provided on `ToneLocaleOption.subtitle`. Defaults to `false`. */
  showSubtitle?: boolean;
  /** Trigger size (`"sm"` = 32px, `"md"` = 36px). */
  size?: "sm" | "md";
  /** Show trailing chevron on trigger (defaults to `true` for `"outline"` in popover/menu mode). */
  showChevron?: boolean;
  /** Custom leading icon or `false` to hide it. Defaults to `Globe`. */
  icon?: React.ReactNode | false;
  /** Dialog heading when `presentation="dialog"`. Defaults to `"语言"` / `"Language"`. */
  dialogTitle?: string;
  /** Preferred anchored overlay side (used when `presentation="popover" | "menu"` or segmented overflow). */
  side?: "top" | "bottom";
  /** Preferred anchored overlay alignment. */
  align?: "start" | "center" | "end";
  /** Distance in px between trigger and anchored overlay. */
  sideOffset?: number;
  /** Opt-in search filter for large 15+ locale catalogs (off by default). */
  searchable?: boolean;
  /** Custom search placeholder when `searchable` is enabled. */
  searchPlaceholder?: string;
  /** Empty-search message when `searchable` is enabled. */
  emptyMessage?: string;
  /** Morph dialog into a bottom `ToneSheet` on mobile `< 768px` viewports. */
  mobileSheet?: boolean;
  /** Max visible pills before overflowing into a popover when `variant="segmented"` (default `2`). */
  segmentedVisibleCount?: number;
  /** Controlled open state. */
  open?: boolean;
  /** Open-state change callback. */
  onOpenChange?: (open: boolean) => void;
  /** Disable interaction. */
  disabled?: boolean;
  /** Accessible label for trigger & radiogroup. */
  ariaLabel?: string;
  /** UI chrome locale for default aria/dialog copy. */
  locale?: ToneLocale;
  /** Extra classes for the trigger button (or root container when `variant="inline" | "segmented"`). */
  className?: string;
  /** Extra classes for the modal, popover, or menu surface. */
  contentClassName?: string;
  /** Optional `data-lang-switcher-trigger` attribute value for testing/analytics hooks. */
  triggerDataId?: string;
  /** Optional `data-lang-switcher-panel` attribute value for testing/analytics hooks. */
  panelDataId?: string;
}

function matchesOption(opt: ToneLocaleOption, rawQuery: string): boolean {
  const q = rawQuery.trim().toLowerCase();
  if (!q) return true;
  if (opt.value.toLowerCase().includes(q)) return true;
  if (opt.label.toLowerCase().includes(q)) return true;
  if (opt.glyph?.toLowerCase().includes(q)) return true;
  if (opt.subtitle?.toLowerCase().includes(q)) return true;
  if (opt.shortLabel?.toLowerCase().includes(q)) return true;
  if (opt.htmlLang?.toLowerCase().includes(q)) return true;
  return Boolean(opt.keywords?.some((kw) => kw.toLowerCase().includes(q)));
}

function resolveOptionDir(opt: ToneLocaleOption): "ltr" | "rtl" {
  return opt.dir ?? resolveToneLocaleDirection(opt.value);
}

function resolveShortLabel(opt: ToneLocaleOption): string {
  return opt.shortLabel ?? opt.value.toUpperCase();
}

function resolveScriptGlyph(opt: ToneLocaleOption): string {
  if (opt.glyph) return opt.glyph;
  const known = DEFAULT_SCRIPT_GLYPHS[opt.value.toLowerCase()];
  if (known) return known;
  if (opt.shortLabel) return opt.shortLabel;
  return opt.value.slice(0, 2).toUpperCase();
}

function LocaleGlyphKeycap({
  glyph,
  selected,
  compact = false,
}: {
  glyph: string;
  selected: boolean;
  compact?: boolean;
}) {
  return (
    <span
      aria-hidden="true"
      className={toneCn(
        "inline-flex shrink-0 items-center justify-center font-semibold leading-none tracking-[-0.02em] transition-[background-color,border-color,color,box-shadow] duration-[var(--tone-dur-instant)]",
        compact
          ? "size-6 rounded-[var(--tone-radius-sm)] text-[length:var(--tone-text-xs)]"
          : "size-[30px] rounded-[var(--tone-radius-md)] text-[length:var(--tone-text-xs)]",
        selected
          ? "border border-transparent bg-[var(--tone-primary)] text-[var(--tone-ink-on-primary)] shadow-[var(--tone-bevel-primary)]"
          : "border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] text-[var(--tone-ink)] shadow-[var(--tone-specular-top),var(--tone-shadow-xs)] group-hover:border-[var(--tone-border-strong)]",
      )}
    >
      {glyph}
    </span>
  );
}

/**
 * Refined, zero-bloat language & locale switcher featuring sculpted monochrome script-glyph
 * keycaps (`简`, `Aa`, `あ`, `한`, `ع`) across centered dialog, anchored dropdown popover,
 * compact menu, segmented pill, and inline grid forms.
 */
export const ToneLocaleSwitcher = React.forwardRef<HTMLButtonElement, ToneLocaleSwitcherProps>(
  function ToneLocaleSwitcher(
    {
      locales = TONE_COMMON_LOCALES,
      value: controlledValue,
      defaultValue,
      onValueChange,
      variant = "outline",
      presentation = "dialog",
      columns = "auto",
      triggerDisplay = "auto",
      showGlyph = true,
      showSubtitle = false,
      size = "sm",
      showChevron,
      icon,
      dialogTitle,
      side = "bottom",
      align = "end",
      sideOffset = 6,
      searchable = false,
      searchPlaceholder,
      emptyMessage,
      mobileSheet = false,
      segmentedVisibleCount = 2,
      open: controlledOpen,
      onOpenChange,
      disabled = false,
      ariaLabel,
      locale: localeProp,
      className = "",
      contentClassName = "",
      triggerDataId,
      panelDataId,
    },
    forwardedRef,
  ) {
    const uiLocale = useToneLocale(localeProp);
    const isZh = uiLocale === "zh" || uiLocale === "zh-tw";
    const motionMode = useToneMotionMode();
    const segmentedLayoutId = React.useId();
    const triggerRef = React.useRef<HTMLButtonElement | null>(null);
    const gridRefs = React.useRef<Array<HTMLButtonElement | null>>([]);
    const portal = useToneBasePortal(triggerRef);

    const [uncontrolledValue, setUncontrolledValue] = React.useState(
      () => defaultValue ?? locales[0]?.value ?? "en",
    );
    const isValueControlled = controlledValue !== undefined;
    const value = isValueControlled ? controlledValue : uncontrolledValue;

    const [uncontrolledOpen, setUncontrolledOpen] = React.useState(false);
    const isOpenControlled = controlledOpen !== undefined;
    const open = isOpenControlled ? controlledOpen : uncontrolledOpen;
    const [query, setQuery] = React.useState("");

    const setOpen = React.useCallback(
      (next: boolean) => {
        if (!isOpenControlled) setUncontrolledOpen(next);
        onOpenChange?.(next);
        if (!next) setQuery("");
      },
      [isOpenControlled, onOpenChange],
    );

    const handleSelect = React.useCallback(
      (next: string) => {
        triggerToneHaptic("selection");
        if (!isValueControlled) setUncontrolledValue(next);
        onValueChange?.(next);
        setOpen(false);
      },
      [isValueControlled, onValueChange, setOpen],
    );

    const activeOption = React.useMemo(
      () => locales.find((item) => item.value === value) ?? locales[0],
      [locales, value],
    );

    const filteredLocales = React.useMemo(
      () => (searchable ? locales.filter((item) => matchesOption(item, query)) : locales),
      [locales, query, searchable],
    );

    const useFloatingLayer =
      variant === "segmented" ||
      (variant !== "inline" && (presentation === "popover" || presentation === "menu"));
    const { zIndex: floatingZIndex } = useModalStack(
      open && useFloatingLayer,
      undefined,
      "floating",
    );

    const resolvedDisplay: Exclude<ToneLocaleTriggerDisplay, "auto"> =
      triggerDisplay === "auto"
        ? variant === "icon"
          ? "icon"
          : variant === "glyph"
            ? "glyph"
            : variant === "ghost"
              ? "short"
              : "name"
        : triggerDisplay;

    const resolvedShowChevron = showChevron ?? (variant === "outline" && presentation !== "dialog");
    const resolvedDialogTitle = dialogTitle ?? (isZh ? "语言" : "Language");
    const resolvedAriaLabel =
      ariaLabel ??
      (activeOption
        ? isZh
          ? `语言：${activeOption.label}`
          : `Language: ${activeOption.label}`
        : isZh
          ? "选择语言"
          : "Select language");
    const resolvedSearchPlaceholder = searchPlaceholder ?? (isZh ? "筛选语言..." : "Filter...");
    const resolvedEmptyMessage = emptyMessage ?? (isZh ? "无匹配语言" : "No matching language");

    const resolvedColumnCount: 1 | 2 | 3 =
      columns === "auto"
        ? filteredLocales.length <= 1
          ? 1
          : filteredLocales.length > 10 && presentation === "dialog"
            ? 3
            : filteredLocales.length <= 3 && presentation === "popover"
              ? 1
              : 2
        : columns;

    const gridColsClass =
      resolvedColumnCount === 1
        ? "grid-cols-1"
        : resolvedColumnCount === 3
          ? "grid-cols-2 sm:grid-cols-3"
          : "grid-cols-2";

    const handleGridKeyDown = (
      e: React.KeyboardEvent,
      idx: number,
      list: readonly ToneLocaleOption[],
    ) => {
      const total = list.length;
      if (total <= 1) return;
      const stepCols = resolvedColumnCount;
      const isRtl = resolveToneLocaleDirection(uiLocale) === "rtl";
      const hDelta = isRtl ? -1 : 1;
      let nextIdx: number | null = null;
      if (e.key === "ArrowRight") nextIdx = (idx + hDelta + total) % total;
      else if (e.key === "ArrowLeft") nextIdx = (idx - hDelta + total) % total;
      else if (e.key === "ArrowDown") nextIdx = (idx + stepCols) % total;
      else if (e.key === "ArrowUp") nextIdx = (idx - stepCols + total) % total;
      else if (e.key === "Home") nextIdx = 0;
      else if (e.key === "End") nextIdx = total - 1;
      if (nextIdx === null) return;
      e.preventDefault();
      gridRefs.current[nextIdx]?.focus();
    };

    const renderLeadingIcon = () => {
      if (resolvedDisplay === "glyph") return null;
      if (icon === false) return null;
      if (icon !== undefined) return <span className="inline-flex shrink-0">{icon}</span>;
      return (
        <Globe
          aria-hidden="true"
          className={toneCn(
            "shrink-0",
            variant === "icon" ? "size-4" : "size-3.5 text-[var(--tone-ink-secondary)]",
          )}
          strokeWidth={TONE_ICON_STROKE}
          absoluteStrokeWidth
        />
      );
    };

    const renderTriggerInner = () => (
      <>
        {renderLeadingIcon()}
        {resolvedDisplay === "name" && activeOption ? (
          <span
            lang={activeOption.htmlLang ?? activeOption.value}
            dir={resolveOptionDir(activeOption)}
            className="truncate"
          >
            {activeOption.label}
          </span>
        ) : null}
        {resolvedDisplay === "short" && activeOption ? (
          <span
            lang={activeOption.htmlLang ?? activeOption.value}
            className="text-[length:var(--tone-text-xs)] leading-none font-medium tracking-[0.01em]"
          >
            {resolveShortLabel(activeOption)}
          </span>
        ) : null}
        {resolvedDisplay === "glyph" && activeOption ? (
          <span
            lang={activeOption.htmlLang ?? activeOption.value}
            className="text-[length:var(--tone-text-xs)] leading-none font-semibold tracking-[-0.02em]"
          >
            {resolveScriptGlyph(activeOption)}
          </span>
        ) : null}
        {resolvedShowChevron ? (
          <ChevronDown
            aria-hidden="true"
            className={toneCn(
              "size-3.5 shrink-0 text-[var(--tone-ink-muted)] transition-transform duration-[var(--tone-dur-micro)]",
              side === "top" ? (open ? "" : "rotate-180") : open ? "rotate-180" : "",
            )}
            strokeWidth={TONE_ICON_STROKE}
            absoluteStrokeWidth
          />
        ) : null}
      </>
    );

    const triggerClasses = toneCn(
      "tone-focus tone-pressable inline-flex cursor-pointer items-center justify-center rounded-[var(--tone-radius-md)] transition-[background-color,border-color,color,box-shadow] duration-[var(--tone-dur-micro)] disabled:cursor-not-allowed disabled:opacity-45",
      variant === "icon"
        ? toneCn(
            "tone-touch-target text-[var(--tone-ink-secondary)] hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-ink)] data-[open=true]:bg-[var(--tone-bg-stage)] data-[open=true]:text-[var(--tone-ink)]",
            size === "md"
              ? "h-[var(--tone-control-h-md)] w-[var(--tone-control-h-md)]"
              : "h-[var(--tone-control-h-sm)] w-[var(--tone-control-h-sm)]",
          )
        : variant === "glyph"
          ? toneCn(
              "tone-touch-target border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] text-[var(--tone-ink)] shadow-[var(--tone-specular-top),var(--tone-shadow-xs)] hover:border-[var(--tone-border-strong)] hover:bg-[var(--tone-bg-hover)] data-[open=true]:border-[var(--tone-border-strong)] data-[open=true]:bg-[var(--tone-bg-stage)]",
              size === "md"
                ? "h-[var(--tone-control-h-md)] w-[var(--tone-control-h-md)]"
                : "h-[var(--tone-control-h-sm)] w-[var(--tone-control-h-sm)]",
            )
          : variant === "ghost"
            ? toneCn(
                "tone-touch-target gap-1.5 text-[var(--tone-ink-secondary)] hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-ink)] data-[open=true]:bg-[var(--tone-bg-stage)] data-[open=true]:text-[var(--tone-ink)]",
                size === "md"
                  ? "h-[var(--tone-control-h-md)] px-2.5 text-[length:var(--tone-text-sm)]"
                  : "h-[var(--tone-control-h-sm)] px-2 text-[length:var(--tone-text-sm)]",
              )
            : toneCn(
                "tone-touch-target gap-2 border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] font-medium text-[var(--tone-ink)] shadow-[var(--tone-specular-top),var(--tone-shadow-xs)] hover:border-[var(--tone-border-strong)] hover:bg-[var(--tone-bg-hover)] data-[open=true]:bg-[var(--tone-bg-stage)]",
                size === "md"
                  ? "h-[var(--tone-control-h-md)] px-3 text-[length:var(--tone-text-sm)]"
                  : "h-[var(--tone-control-h-sm)] px-2.5 text-[length:var(--tone-text-sm)]",
              ),
      className,
    );

    const renderTileGrid = (
      list: readonly ToneLocaleOption[],
      compact = false,
      customColsClass?: string,
    ) => (
      <div
        role="radiogroup"
        aria-label={resolvedAriaLabel}
        className={toneCn("grid", compact ? "gap-1" : "gap-2", customColsClass ?? gridColsClass)}
      >
        {list.length === 0 ? (
          <div className="col-span-full px-3 py-6 text-center text-[length:var(--tone-text-caption)] text-[var(--tone-ink-muted)]">
            {resolvedEmptyMessage}
          </div>
        ) : (
          list.map((opt, idx) => {
            const selected = opt.value === value;
            const subtitle =
              showSubtitle && opt.subtitle && opt.subtitle !== opt.label ? opt.subtitle : null;
            return (
              <button
                key={opt.value}
                ref={(el) => {
                  gridRefs.current[idx] = el;
                  if (idx === 0 && variant === "inline") {
                    if (typeof forwardedRef === "function") forwardedRef(el);
                    else if (forwardedRef) forwardedRef.current = el;
                  }
                }}
                type="button"
                role="radio"
                aria-checked={selected}
                disabled={disabled || opt.disabled}
                data-slot="locale-option"
                data-lang-option={opt.value}
                data-selected={selected ? "true" : undefined}
                onKeyDown={(e) => handleGridKeyDown(e, idx, list)}
                onClick={() => {
                  if (disabled || opt.disabled) return;
                  handleSelect(opt.value);
                }}
                className={toneCn(
                  "group tone-focus tone-pressable tone-touch-target flex w-full items-center gap-2.5 rounded-[var(--tone-radius-lg)] border text-start transition-[background-color,border-color,color,box-shadow] duration-[var(--tone-dur-instant)] ease-[var(--tone-ease-out)] disabled:cursor-not-allowed disabled:opacity-45",
                  compact ? "min-h-[40px] px-2 py-1.5" : "min-h-[48px] px-2.5 py-2",
                  selected
                    ? "border-[var(--tone-border-strong)] bg-[var(--tone-bg-surface)] text-[var(--tone-ink)] shadow-[var(--tone-specular-top),var(--tone-shadow-xs)]"
                    : "border-transparent bg-transparent text-[var(--tone-ink-secondary)] hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-ink)]",
                  disabled || opt.disabled ? "cursor-not-allowed" : "cursor-pointer",
                )}
              >
                {showGlyph ? (
                  <LocaleGlyphKeycap
                    glyph={resolveScriptGlyph(opt)}
                    selected={selected}
                    compact={compact}
                  />
                ) : null}
                <span className="min-w-0 flex-1 text-start">
                  <span
                    className={toneCn(
                      "block truncate text-[length:var(--tone-text-sm)] leading-tight",
                      selected ? "font-semibold text-[var(--tone-ink)]" : "font-medium",
                    )}
                  >
                    <bdi lang={opt.htmlLang ?? opt.value} dir={resolveOptionDir(opt)}>
                      {opt.label}
                    </bdi>
                  </span>
                  {subtitle ? (
                    <span className="mt-0.5 block truncate text-[length:var(--tone-text-xs)] leading-tight font-normal text-[var(--tone-ink-muted)]">
                      {subtitle}
                    </span>
                  ) : null}
                </span>
                {selected ? (
                  showGlyph ? (
                    <span
                      aria-hidden="true"
                      className="size-1.5 shrink-0 rounded-full bg-[var(--tone-primary)]"
                    />
                  ) : (
                    <Check
                      aria-hidden="true"
                      size={14}
                      strokeWidth={1.75}
                      absoluteStrokeWidth
                      className="shrink-0 text-[var(--tone-ink)]"
                    />
                  )
                ) : null}
              </button>
            );
          })
        )}
      </div>
    );

    const renderSearchBox = () =>
      searchable ? (
        <ToneInput
          size="sm"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          leadingIcon={<Search size={12} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />}
          placeholder={resolvedSearchPlaceholder}
          clearable
          onClear={() => setQuery("")}
          locale={uiLocale}
        />
      ) : null;

    /* ------------------------------------------------------------------------
     * 1. Inline Embedded Grid
     * ---------------------------------------------------------------------- */
    if (variant === "inline") {
      return (
        <div
          data-slot="locale-switcher"
          data-variant="inline"
          className={toneCn("w-full space-y-2 p-1", className)}
        >
          {renderSearchBox()}
          {renderTileGrid(filteredLocales, true)}
        </div>
      );
    }

    /* ------------------------------------------------------------------------
     * 2. Segmented Pill (Direct Switch + Optional Anchored Overflow Popover)
     * ---------------------------------------------------------------------- */
    if (variant === "segmented") {
      const cap = Math.max(2, segmentedVisibleCount);
      const visibleList = locales.slice(0, cap);
      if (activeOption && !visibleList.some((item) => item.value === activeOption.value)) {
        visibleList[visibleList.length - 1] = activeOption;
      }
      const overflowList = locales.filter(
        (item) => !visibleList.some((v) => v.value === item.value),
      );
      const pillTransition = resolveToneTransition(TONE_SPRING_SNAPPY, motionMode);

      return (
        <div
          data-slot="locale-switcher"
          data-variant="segmented"
          role="radiogroup"
          aria-label={resolvedAriaLabel}
          className={toneCn(
            "inline-flex items-center gap-0.5 rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] p-0.5",
            className,
          )}
        >
          {visibleList.map((opt, idx) => {
            const selected = opt.value === value;
            return (
              <button
                key={opt.value}
                ref={overflowList.length === 0 && idx === 0 ? forwardedRef : undefined}
                type="button"
                role="radio"
                aria-checked={selected}
                tabIndex={selected ? 0 : -1}
                disabled={disabled || opt.disabled}
                data-slot="locale-option"
                data-lang-option={opt.value}
                onKeyDown={(e) => {
                  const total = visibleList.length;
                  if (total <= 1) return;
                  const isRtl = resolveToneLocaleDirection(uiLocale) === "rtl";
                  const hDelta = isRtl ? -1 : 1;
                  let nextIdx: number | null = null;
                  if (e.key === "ArrowRight") nextIdx = (idx + hDelta + total) % total;
                  else if (e.key === "ArrowLeft") nextIdx = (idx - hDelta + total) % total;
                  else if (e.key === "Home") nextIdx = 0;
                  else if (e.key === "End") nextIdx = total - 1;
                  if (nextIdx === null) return;
                  e.preventDefault();
                  const nextOpt = visibleList[nextIdx];
                  if (nextOpt && !disabled && !nextOpt.disabled) {
                    handleSelect(nextOpt.value);
                  }
                }}
                onClick={() => {
                  if (disabled || opt.disabled) return;
                  handleSelect(opt.value);
                }}
                className={toneCn(
                  "tone-focus tone-touch-target relative inline-flex cursor-pointer items-center justify-center rounded-[var(--tone-radius-sm)] px-2.5 text-[length:var(--tone-text-xs)] font-medium transition-colors duration-[var(--tone-dur-instant)] disabled:cursor-not-allowed disabled:opacity-45",
                  size === "md" ? "h-8" : "h-7",
                  selected
                    ? "text-[var(--tone-ink)]"
                    : "text-[var(--tone-ink-muted)] hover:text-[var(--tone-ink)]",
                )}
              >
                {selected ? (
                  <motion.span
                    layoutId={
                      motionMode === "normal" ? `tone-locale-seg-${segmentedLayoutId}` : undefined
                    }
                    transition={pillTransition}
                    aria-hidden="true"
                    className="absolute inset-0 rounded-[var(--tone-radius-sm)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] shadow-[var(--tone-specular-top),var(--tone-shadow-xs)]"
                  />
                ) : null}
                <span
                  lang={opt.htmlLang ?? opt.value}
                  dir={resolveOptionDir(opt)}
                  className="relative z-10 leading-none"
                >
                  {locales.length <= 3 && resolvedDisplay === "name"
                    ? opt.label
                    : resolveShortLabel(opt)}
                </span>
              </button>
            );
          })}

          {overflowList.length > 0 ? (
            <>
              <span ref={portal.probeRef} style={{ display: "none" }} aria-hidden="true" />
              <BasePopover.Root open={open} onOpenChange={setOpen} modal={false}>
                <BasePopover.Trigger
                  ref={mergeRefs(triggerRef, forwardedRef)}
                  disabled={disabled}
                  data-slot="locale-switcher-trigger"
                  data-lang-switcher-trigger={triggerDataId}
                  data-open={open ? "true" : "false"}
                  aria-label={isZh ? "更多语言" : "More languages"}
                  className={toneCn(
                    "tone-focus tone-touch-target inline-flex cursor-pointer items-center justify-center rounded-[var(--tone-radius-sm)] text-[var(--tone-ink-muted)] transition-colors duration-[var(--tone-dur-micro)] hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-ink)] data-[open=true]:bg-[var(--tone-bg-surface)] data-[open=true]:text-[var(--tone-ink)]",
                    size === "md" ? "size-8" : "size-7",
                  )}
                >
                  <ChevronDown
                    aria-hidden="true"
                    className={toneCn(
                      "size-3.5 transition-transform duration-[var(--tone-dur-micro)]",
                      open ? "rotate-180" : "",
                    )}
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                </BasePopover.Trigger>
                <BasePopover.Portal container={portal.container}>
                  <div
                    data-tone-portal-layer="true"
                    {...portal.attrs}
                    className={portal.className || undefined}
                    style={{
                      display: "contents",
                      ...(portal.inlineVars as React.CSSProperties),
                    }}
                  >
                    <BasePopover.Positioner
                      side={side}
                      align={align}
                      sideOffset={sideOffset}
                      collisionPadding={8}
                      style={{ zIndex: floatingZIndex }}
                    >
                      <BasePopover.Popup
                        aria-label={resolvedAriaLabel}
                        data-slot="locale-switcher-panel"
                        data-lang-switcher-panel={panelDataId}
                        data-tone-floating-popup="true"
                        data-tone-glass-host=""
                        data-tone-glass-surface="true"
                        style={
                          {
                            fontFamily: "var(--tone-font-sans)",
                            "--tone-parent-radius": "var(--tone-radius-xl)",
                            "--tone-parent-pad": "8px",
                            "--tone-radius-concentric":
                              "max(calc(var(--tone-radius-xl) - 8px), 2px)",
                          } as React.CSSProperties
                        }
                        className={toneCn(
                          "tone-no-print tone-glass-floating tone-popup-motion relative overflow-visible rounded-[var(--tone-radius-xl)] border p-2 text-[var(--tone-ink)] outline-none focus-visible:shadow-[var(--tone-shadow-focus)]",
                          overflowList.length > 4
                            ? "w-[min(calc(100vw-24px),316px)]"
                            : "w-[min(calc(100vw-24px),200px)]",
                          contentClassName,
                        )}
                      >
                        <div className="tone-scrollbar relative z-10 max-h-[min(360px,calc(100dvh-96px))] overflow-y-auto overscroll-contain">
                          <ToneGlassSurfaceProvider tier="floating">
                            {renderTileGrid(
                              overflowList,
                              true,
                              overflowList.length > 4 ? "grid-cols-2" : "grid-cols-1",
                            )}
                          </ToneGlassSurfaceProvider>
                        </div>
                      </BasePopover.Popup>
                    </BasePopover.Positioner>
                  </div>
                </BasePopover.Portal>
              </BasePopover.Root>
            </>
          ) : null}
        </div>
      );
    }

    /* ------------------------------------------------------------------------
     * 3. Anchored Non-Modal Dropdown Popover (Zero Scrim · Sculpted Grid Card)
     * ---------------------------------------------------------------------- */
    if (presentation === "popover") {
      const popoverWidthClass =
        resolvedColumnCount === 3
          ? "w-[min(calc(100vw-24px),460px)]"
          : resolvedColumnCount === 2
            ? "w-[min(calc(100vw-24px),328px)]"
            : "w-[min(calc(100vw-24px),208px)]";

      return (
        <>
          <span ref={portal.probeRef} style={{ display: "none" }} aria-hidden="true" />
          <BasePopover.Root open={open} onOpenChange={setOpen} modal={false}>
            <BasePopover.Trigger
              ref={mergeRefs(triggerRef, forwardedRef)}
              disabled={disabled}
              data-slot="locale-switcher-trigger"
              data-lang-switcher-trigger={triggerDataId}
              data-open={open ? "true" : "false"}
              aria-label={resolvedAriaLabel}
              title={activeOption?.label}
              className={triggerClasses}
            >
              {renderTriggerInner()}
            </BasePopover.Trigger>
            <BasePopover.Portal container={portal.container}>
              <div
                data-tone-portal-layer="true"
                {...portal.attrs}
                className={portal.className || undefined}
                style={{
                  display: "contents",
                  ...(portal.inlineVars as React.CSSProperties),
                }}
              >
                <BasePopover.Positioner
                  side={side}
                  align={align}
                  sideOffset={sideOffset}
                  collisionPadding={8}
                  style={{ zIndex: floatingZIndex }}
                >
                  <BasePopover.Popup
                    aria-label={resolvedAriaLabel}
                    data-slot="locale-switcher-panel"
                    data-lang-switcher-panel={panelDataId}
                    data-tone-floating-popup="true"
                    data-tone-glass-host=""
                    data-tone-glass-surface="true"
                    style={
                      {
                        fontFamily: "var(--tone-font-sans)",
                        "--tone-parent-radius": "var(--tone-radius-xl)",
                        "--tone-parent-pad": "8px",
                        "--tone-radius-concentric": "max(calc(var(--tone-radius-xl) - 8px), 2px)",
                      } as React.CSSProperties
                    }
                    className={toneCn(
                      "tone-no-print tone-glass-floating tone-popup-motion relative overflow-visible rounded-[var(--tone-radius-xl)] border p-2 text-[var(--tone-ink)] outline-none focus-visible:shadow-[var(--tone-shadow-focus)]",
                      popoverWidthClass,
                      contentClassName,
                    )}
                  >
                    <div className="tone-scrollbar relative z-10 max-h-[min(400px,calc(100dvh-96px))] space-y-2 overflow-y-auto overscroll-contain">
                      <ToneGlassSurfaceProvider tier="floating">
                        {renderSearchBox()}
                        {renderTileGrid(filteredLocales, true)}
                      </ToneGlassSurfaceProvider>
                    </div>
                  </BasePopover.Popup>
                </BasePopover.Positioner>
              </div>
            </BasePopover.Portal>
          </BasePopover.Root>
        </>
      );
    }

    /* ------------------------------------------------------------------------
     * 4. Compact Single-Column Base UI Menu (Typeahead + Dense Toolbars)
     * ---------------------------------------------------------------------- */
    if (presentation === "menu") {
      return (
        <>
          <span ref={portal.probeRef} style={{ display: "none" }} aria-hidden="true" />
          <Menu.Root open={open} onOpenChange={setOpen} disabled={disabled} modal={false}>
            <Menu.Trigger
              ref={mergeRefs(triggerRef, forwardedRef)}
              disabled={disabled}
              data-slot="locale-switcher-trigger"
              data-lang-switcher-trigger={triggerDataId}
              data-open={open ? "true" : "false"}
              aria-label={resolvedAriaLabel}
              title={activeOption?.label}
              className={triggerClasses}
            >
              {renderTriggerInner()}
            </Menu.Trigger>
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
                  sideOffset={sideOffset}
                  collisionPadding={8}
                  style={{ zIndex: floatingZIndex }}
                >
                  <Menu.Popup
                    aria-label={resolvedAriaLabel}
                    data-slot="locale-switcher-panel"
                    data-lang-switcher-panel={panelDataId}
                    data-tone-floating-popup="true"
                    data-tone-glass-host=""
                    data-tone-glass-surface="true"
                    style={
                      {
                        fontFamily: "var(--tone-font-sans)",
                        "--tone-parent-radius": "var(--tone-radius-lg)",
                        "--tone-parent-pad": "6px",
                        "--tone-radius-concentric": "max(calc(var(--tone-radius-lg) - 6px), 2px)",
                      } as React.CSSProperties
                    }
                    className={toneCn(
                      "tone-no-print tone-glass-floating tone-popup-motion relative max-w-[calc(100vw-16px)] min-w-[184px] overflow-visible rounded-[var(--tone-radius-lg)] border p-1.5 text-[var(--tone-ink)] outline-none focus-visible:shadow-[var(--tone-shadow-focus)]",
                      contentClassName,
                    )}
                  >
                    <div className="tone-scrollbar relative z-10 max-h-[min(360px,calc(100dvh-96px))] space-y-1.5 overflow-y-auto overscroll-contain">
                      <ToneGlassSurfaceProvider tier="floating">
                        {renderSearchBox()}
                        <Menu.RadioGroup
                          value={value}
                          onValueChange={(next) => {
                            if (typeof next === "string") handleSelect(next);
                          }}
                          className="flex flex-col gap-0.5"
                        >
                          {filteredLocales.length === 0 ? (
                            <div className="px-2 py-4 text-center text-[length:var(--tone-text-sm)] text-[var(--tone-ink-muted)]">
                              {resolvedEmptyMessage}
                            </div>
                          ) : (
                            filteredLocales.map((opt) => {
                              const selected = opt.value === value;
                              return (
                                <Menu.RadioItem
                                  key={opt.value}
                                  value={opt.value}
                                  disabled={Boolean(disabled || opt.disabled)}
                                  data-slot="locale-option"
                                  data-lang-option={opt.value}
                                  data-selected={selected ? "true" : undefined}
                                  className={toneCn(
                                    "group tone-focus flex h-9 w-full items-center gap-2 rounded-[var(--tone-radius-md)] px-2 text-start text-[length:var(--tone-text-sm)] outline-none transition-colors duration-[var(--tone-dur-instant)] ease-[var(--tone-ease-out)] data-[highlighted]:bg-[var(--tone-bg-hover)] data-[highlighted]:text-[var(--tone-ink)]",
                                    selected
                                      ? "bg-[var(--tone-bg-selected)] font-semibold text-[var(--tone-ink)]"
                                      : "font-medium text-[var(--tone-ink-secondary)]",
                                    disabled || opt.disabled
                                      ? "cursor-not-allowed opacity-45"
                                      : "cursor-pointer",
                                  )}
                                >
                                  {showGlyph ? (
                                    <LocaleGlyphKeycap
                                      glyph={resolveScriptGlyph(opt)}
                                      selected={selected}
                                      compact
                                    />
                                  ) : null}
                                  <span className="min-w-0 flex-1 truncate text-start">
                                    <bdi
                                      lang={opt.htmlLang ?? opt.value}
                                      dir={resolveOptionDir(opt)}
                                    >
                                      {opt.label}
                                    </bdi>
                                  </span>
                                  <Menu.RadioItemIndicator className="inline-flex shrink-0 items-center justify-center text-[var(--tone-ink)]">
                                    {showGlyph ? (
                                      <span
                                        aria-hidden="true"
                                        className="size-1.5 rounded-full bg-[var(--tone-primary)]"
                                      />
                                    ) : (
                                      <Check
                                        aria-hidden="true"
                                        size={14}
                                        strokeWidth={1.75}
                                        absoluteStrokeWidth
                                      />
                                    )}
                                  </Menu.RadioItemIndicator>
                                </Menu.RadioItem>
                              );
                            })
                          )}
                        </Menu.RadioGroup>
                      </ToneGlassSurfaceProvider>
                    </div>
                  </Menu.Popup>
                </Menu.Positioner>
              </div>
            </Menu.Portal>
          </Menu.Root>
        </>
      );
    }

    /* ------------------------------------------------------------------------
     * 5. Centered Light Glass Dialog (Default)
     * ---------------------------------------------------------------------- */
    return (
      <>
        <button
          ref={mergeRefs(triggerRef, forwardedRef)}
          type="button"
          disabled={disabled}
          data-slot="locale-switcher-trigger"
          data-lang-switcher-trigger={triggerDataId}
          data-open={open ? "true" : "false"}
          aria-haspopup="dialog"
          aria-expanded={open}
          aria-label={resolvedAriaLabel}
          title={activeOption?.label}
          onClick={() => setOpen(!open)}
          className={triggerClasses}
        >
          {renderTriggerInner()}
        </button>

        <ToneDialog
          open={open}
          onOpenChange={setOpen}
          title={resolvedDialogTitle}
          maxWidth={resolvedColumnCount === 3 ? "lg" : "md"}
          mobileSheet={mobileSheet}
          locale={uiLocale}
          className={contentClassName}
        >
          <div
            data-slot="locale-switcher-panel"
            data-lang-switcher-panel={panelDataId}
            className="space-y-3 pt-1 pb-3"
          >
            {renderSearchBox()}
            {renderTileGrid(filteredLocales, false)}
          </div>
        </ToneDialog>
      </>
    );
  },
);

export const LocaleSwitcher = ToneLocaleSwitcher;
