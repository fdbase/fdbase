/**
 * Shared Shell helpers:
 * - Reactive bilingual copy helper (`shellText`) honoring `resolvedLocale()` without modifying `i18n/locales/*.ts`.
 * - 4-way directional Popover animation classes (`directionalPopoverClasses`) synced with NSH `<Popover onPosition>`.
 */
import type { Placement } from "nsh";
import { resolvedLocale } from "../lib/i18n";

/** Returns reactive Simplified Chinese or English text matching `resolvedLocale()`. */
export function shellText(zh: string, en: string): string {
  return resolvedLocale() === "zh-CN" ? zh : en;
}

/**
 * Returns Tone UI directional entrance/exit classes (`4px` travel + `scale-[0.98]`)
 * matching the resolved placement reported by NSH `<Popover onPosition>`.
 */
export function directionalPopoverClasses(placement: Placement): string {
  switch (placement) {
    case "top":
      return "opacity-0 scale-[0.98] translate-y-1";
    case "bottom":
      return "opacity-0 scale-[0.98] -translate-y-1";
    case "left":
      return "opacity-0 scale-[0.98] translate-x-1";
    case "right":
      return "opacity-0 scale-[0.98] -translate-x-1";
    default:
      return "opacity-0 scale-[0.98] -translate-y-1";
  }
}
