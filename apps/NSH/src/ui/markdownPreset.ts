/**
 * Unified Tone UI Markdown reading type-scale & streaming preset for NSH `<TextView>`.
 * Shared across `MessageRichBlocks` (Chat & Bots) and `FilesView` Markdown preview so
 * headings, `strong` weight (500 to prevent heavy CJK blur), inline code, blockquotes,
 * alerts, formulas, tables, footnotes, and native `<TextView options={{ streaming: true }}>`
 * stay 100% consistent.
 */
import type { MarkdownOptions, TextViewClasses, TextViewStyles } from "nsh/base";
import {
  calibrateFontWeight,
  DEFAULT_TYPOGRAPHY,
  resolveMonoFontFamily,
  type TypographyPrefs,
} from "../lib/typography";

/** Unified Markdown reading classes calibrated for CJK + Latin legibility. */
export const TONE_MARKDOWN_CLASSES: Readonly<TextViewClasses> = {
  root: "text-base text-foreground",
  paragraph: "leading-[1.72] text-foreground",
  heading: "font-semibold text-foreground",
  heading1: "text-xl font-semibold text-foreground",
  heading2: "text-lg font-semibold text-foreground",
  heading3: "text-base font-semibold text-foreground",
  heading4: "text-base font-semibold text-foreground",
  heading5: "text-base font-medium text-foreground",
  heading6: "text-base text-ink-secondary",
  strong: "font-medium text-foreground",
  code: "font-mono bg-code-bg px-1 py-0.5 rounded-xs text-sm text-foreground",
  keyboard: "font-mono bg-tint-field border border-border px-1.5 py-0.5 rounded-xs text-xs text-foreground",
  codeBlock: "rounded-md bg-code-bg border border-border overflow-hidden",
  codeBlockHeader: "gap-1",
  codeBlockCode: "font-mono text-sm leading-relaxed text-foreground",
  blockquote: "border-l-2 border-outline pl-3 text-ink-secondary",
  alert: "rounded-md px-3 py-2 bg-tint-field border-l-2",
  alertNote: "border-cobalt bg-tint-field",
  alertTip: "border-added bg-tint-field",
  alertImportant: "border-foreground bg-tint-field",
  alertWarning: "border-warning bg-warning/8",
  alertCaution: "border-destructive bg-destructive/8",
  link: "text-cobalt",
  listMarker: "text-ink-tertiary tabular-nums",
  math: "text-foreground",
  mathBlock: "rounded-md bg-tint-field px-3 py-2",
  table: "w-full",
  tableHead: "bg-surface",
  tableHeaderCell: "font-medium text-foreground bg-surface px-2.5 py-1.5",
  tableCell: "text-foreground px-2.5 py-1.5",
  rule: "border-t border-border",
  details: "rounded-md bg-tint-field px-3 py-2",
  summary: "font-medium text-foreground",
  summaryMarker: "text-ink-tertiary",
  footnotes: "border-t border-border pt-2 gap-1",
  footnote: "text-xs text-ink-secondary",
  footnoteLabel: "text-xs font-mono text-ink-tertiary tabular-nums",
  footnoteReference: "text-xs text-cobalt tabular-nums",
  searchMatch: "bg-warning/25 rounded-xs",
  currentSearchMatch: "bg-warning/50 rounded-xs",
};

/** Default inline style refinements (dotted link underline calibrated to Tone UI). */
export const TONE_MARKDOWN_STYLES: Readonly<TextViewStyles> = {
  link: {
    textDecorationLine: "underline",
    textDecorationStyle: "dotted",
  },
};

/** Native NSH `<TextView options={...}>` preset enabling incremental streaming Markdown. */
export const TONE_MARKDOWN_STREAMING_OPTIONS: Readonly<MarkdownOptions> = {
  math: true,
  alerts: true,
  html: true,
  links: true,
  images: true,
  streaming: true,
};

/** Static (settled) `<TextView options={...}>` preset for completed messages & file previews. */
export const TONE_MARKDOWN_STATIC_OPTIONS: Readonly<MarkdownOptions> = {
  math: true,
  alerts: true,
  html: true,
  links: true,
  images: true,
  streaming: false,
};

/** Returns the appropriate NSH `MarkdownOptions` for live-streaming vs settled Markdown. */
export function getToneMarkdownOptions(streaming: boolean): MarkdownOptions {
  return streaming ? { ...TONE_MARKDOWN_STREAMING_OPTIONS } : { ...TONE_MARKDOWN_STATIC_OPTIONS };
}

/** Merges optional view-specific class overrides on top of `TONE_MARKDOWN_CLASSES`. */
export function buildToneMarkdownClasses(
  overrides?: Partial<TextViewClasses>,
): TextViewClasses {
  if (!overrides) return { ...TONE_MARKDOWN_CLASSES };
  return { ...TONE_MARKDOWN_CLASSES, ...overrides };
}

export type MarkdownTypographyInput = Pick<
  TypographyPrefs,
  "uiFontWeight" | "headingFontWeight" | "codeFontSize" | "monoFamily"
> & {
  sansFamily?: TypographyPrefs["sansFamily"];
};

/**
 * Builds runtime `TextViewStyles` synchronized with user `TypographyPrefs`
 * (`sansFamily`, `uiFontWeight`, `headingFontWeight`, `codeFontSize`, `monoFamily`).
 * Applies MiSans VF axis calibration when `sansFamily === "misans"`.
 */
export function buildToneMarkdownStyles(
  prefs: MarkdownTypographyInput,
  overrides?: Partial<TextViewStyles>,
): TextViewStyles {
  const monoFont = resolveMonoFontFamily(prefs.monoFamily);
  const sansPreset = prefs.sansFamily ?? DEFAULT_TYPOGRAPHY.sansFamily;
  const base: TextViewStyles = {
    ...TONE_MARKDOWN_STYLES,
    root: { fontWeight: calibrateFontWeight(prefs.uiFontWeight, sansPreset) },
    heading: { fontWeight: calibrateFontWeight(prefs.headingFontWeight, sansPreset) },
    code: {
      fontSize: prefs.codeFontSize,
      fontFamily: monoFont,
    },
    codeBlockCode: {
      fontSize: prefs.codeFontSize,
      fontFamily: monoFont,
    },
  };
  if (!overrides) return base;
  return { ...base, ...overrides };
}
