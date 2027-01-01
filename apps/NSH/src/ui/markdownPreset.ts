/**
 * Unified Tone UI Markdown reading type-scale & streaming preset for NSH `<TextView>` (ZC-03).
 * Shared across `MessageRichBlocks` (Chat & Bots) and `FilesView` Markdown preview so
 * headings, `strong` weight (500 to prevent heavy CJK blur), inline code, blockquotes,
 * links, and native `<TextView options={{ streaming: true }}>` remend stay 100% consistent.
 */
import type { MarkdownOptions, TextViewClasses, TextViewStyles } from "nsh/base";
import { resolveMonoFontFamily, type TypographyPrefs } from "../lib/typography";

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
  heading6: "text-base font-normal text-ink-secondary",
  strong: "font-medium text-foreground",
  code: "font-mono bg-code-bg px-1 py-0.5 rounded-xs text-sm text-foreground",
  codeBlock: "rounded-md bg-code-bg border border-border overflow-hidden",
  codeBlockCode: "font-mono text-sm leading-relaxed text-foreground",
  blockquote: "border-l-2 border-outline pl-3 text-ink-secondary",
  link: "text-cobalt",
  listMarker: "text-ink-tertiary tabular-nums",
  tableHeaderCell: "font-medium text-foreground bg-surface",
  tableCell: "text-foreground",
  rule: "border-t border-border",
};

/** Default inline style refinements (e.g. dotted link underline per ZCode/Tone UI scale). */
export const TONE_MARKDOWN_STYLES: Readonly<TextViewStyles> = {
  link: {
    textDecorationLine: "underline",
    textDecorationStyle: "dotted",
  },
};

/** Native NSH `<TextView options={...}>` preset enabling GPUI streaming Markdown remend. */
export const TONE_MARKDOWN_STREAMING_OPTIONS: Readonly<MarkdownOptions> = {
  streaming: true,
};

/** Static (settled) `<TextView options={...}>` preset for completed messages & file previews. */
export const TONE_MARKDOWN_STATIC_OPTIONS: Readonly<MarkdownOptions> = {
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
>;

/**
 * Builds runtime `TextViewStyles` synchronized with user `TypographyPrefs`
 * (`uiFontWeight`, `headingFontWeight`, `codeFontSize`, `monoFamily`).
 */
export function buildToneMarkdownStyles(
  prefs: MarkdownTypographyInput,
  overrides?: Partial<TextViewStyles>,
): TextViewStyles {
  const monoFont = resolveMonoFontFamily(prefs.monoFamily);
  const base: TextViewStyles = {
    ...TONE_MARKDOWN_STYLES,
    root: { fontWeight: prefs.uiFontWeight },
    heading: { fontWeight: prefs.headingFontWeight },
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
