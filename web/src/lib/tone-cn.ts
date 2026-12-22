import { type ClassValue, clsx } from "clsx";
import { extendTailwindMerge } from "tailwind-merge";

/* ==========================================================================
 * 0. Core Infrastructure Primitives (Class Merge)
 * ========================================================================== */

const toneTwMerge = extendTailwindMerge({
  extend: {
    classGroups: {
      "font-size": [
        {
          text: [
            "tone-display-sm",
            "tone-display-md",
            "tone-display-lg",
            "length:var(--tone-text-xs)",
            "length:var(--tone-text-sm)",
            "length:var(--tone-text-caption)",
            "length:var(--tone-text-base)",
            "length:var(--tone-text-lg)",
            "length:var(--tone-text-xl)",
            "length:var(--tone-text-2xl)",
          ],
        },
      ],
      rounded: [
        {
          rounded: ["tone-sm", "tone-md", "tone-lg", "tone-xl", "tone-pill", "tone-concentric"],
        },
      ],
      shadow: [
        {
          shadow: [
            "tone-xs",
            "tone-sm",
            "tone-md",
            "tone-lg",
            "tone-soft",
            "tone-card",
            "tone-popover",
            "tone-focus",
          ],
        },
      ],
    },
  },
});

/**
 * Conflict-aware Tailwind CSS v4 class merger powered by `clsx` + `tailwind-merge`.
 * Resolves display, spacing, sizing, Tone UI typography (`--tone-text-*`), radii,
 * shadows, opacity, and semantic utilities cleanly across responsive and state modifiers.
 */
export function toneCn(...inputs: ClassValue[]): string {
  return toneTwMerge(clsx(inputs));
}

/** Standard shadcn/ui alias for `toneCn`. */
export const cn = toneCn;
