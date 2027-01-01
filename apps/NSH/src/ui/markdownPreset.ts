/**
 * Unified Tone UI Markdown Preset (`ZC-03`) for `<TextView>` across Chat, Bots, and FilesView.
 *
 * Calibrated reading rhythm:
 * - `leading-[1.72]` body rhythm with `tabular-nums` numeric alignment
 * - `strong: font-medium` to prevent CJK bold stroke blurring
 * - `text-cobalt` dotted links & restrained inline code chips
 */
import type { TextViewClasses, TextViewStyles } from "nsh/base";
import {
  DEFAULT_TYPOGRAPHY,
  resolveMonoFontFamily,
  type TypographyPrefs,
} from "../lib/typography";

export interface ToneMarkdownPresetOptions {
  /** Compact mode for dense cards / inspectors (defaults to false). */
  compact?: boolean;
}

/**
 * Returns unified Tailwind class overrides for NSH `<TextView classes={...} />`.
 */
export function buildToneMarkdownClasses(
  options?: ToneMarkdownPresetOptions,
): TextViewClasses {
  const compact = options?.compact === true;
  return {
    root: compact
      ? "text-sm leading-[1.6] text-foreground tabular-nums"
      : "text-base leading-[1.72] text-foreground tabular-nums",
    paragraph: compact
      ? "leading-[1.6] text-foreground tabular-nums"
      : "leading-[1.72] text-foreground tabular-nums",
    heading1: "text-xl font-semibold text-foreground",
    heading2: "text-lg font-semibold text-foreground",
    heading3: "text-base font-semibold text-foreground",
    heading4: "text-base font-semibold text-foreground",
    strong: "font-medium text-foreground",
    code: "font-mono bg-code-bg px-1 rounded-sm text-sm",
    blockquote: "border-l-2 border-outline pl-3 text-ink-secondary",
    link: "text-cobalt",
  };
}

/**
 * Returns unified runtime style overrides for NSH `<TextView styles={...} />`
 * synchronized with the user's live typography preferences.
 */
export function buildToneMarkdownStyles(
  prefs: TypographyPrefs = DEFAULT_TYPOGRAPHY,
): TextViewStyles {
  return {
    root: {
      fontWeight: prefs.uiFontWeight,
    },
    heading: {
      fontWeight: prefs.headingFontWeight,
    },
    code: {
      fontSize: prefs.codeFontSize,
      fontFamily: resolveMonoFontFamily(prefs.monoFamily),
    },
    link: {
      textDecorationStyle: "dotted",
    },
  };
}
