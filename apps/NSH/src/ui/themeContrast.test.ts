/**
 * WCAG 2.1 AA contrast & restrained shadow verification for `apps/NSH/theme.json` and `nsh.json`.
 * Covers Light/Dark × 5 surfaces (`background`, `surface`, `sidebar`, `card`, `popover`)
 * × 7 semantic foreground tokens (`foreground`, `ink-secondary`, `ink-tertiary`, `cobalt`,
 * `added`, `destructive`, `attention`), asserting every pair >= 4.5:1.
 */
import { describe, expect, test } from "nsh/test";
import nshConfig from "../../nsh.json";
import themeJson from "../../theme.json";
import {
  ACCENT_COLOR_ORDER,
  ACCENT_PALETTES,
  EXPLICIT_ACCENT_COLORS,
  SEMANTIC_STATUS_TOKEN_KEYS,
  THEME_PACK_SLUGS,
} from "../lib/themeEngine";
import { buildRuntimeTheme, DEFAULT_TYPOGRAPHY } from "../lib/typography";

const WCAG_AA_NORMAL_TEXT = 4.5;

const SURFACES = ["background", "surface", "sidebar", "card", "popover"] as const;
const SEMANTIC_FOREGROUNDS = [
  "foreground",
  "ink-secondary",
  "ink-tertiary",
  "cobalt",
  "added",
  "destructive",
  "attention",
] as const;

export function parseHexRgb(hex: string): [number, number, number] {
  const cleaned = hex.trim().replace(/^#/, "");
  if (!/^[0-9a-fA-F]{6}$/.test(cleaned)) {
    throw new Error(`Expected 6-digit hex color, got "${hex}"`);
  }
  const r = Number.parseInt(cleaned.slice(0, 2), 16) / 255;
  const g = Number.parseInt(cleaned.slice(2, 4), 16) / 255;
  const b = Number.parseInt(cleaned.slice(4, 6), 16) / 255;
  return [r, g, b];
}

export function relativeLuminance(hex: string): number {
  const [r, g, b] = parseHexRgb(hex).map((channel) =>
    channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4,
  );
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

export function contrastRatio(foregroundHex: string, backgroundHex: string): number {
  const l1 = relativeLuminance(foregroundHex);
  const l2 = relativeLuminance(backgroundHex);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

function extractShadowAlpha(shadowValue: string): number {
  const match = /rgba\(\s*\d+\s*,\s*\d+\s*,\s*\d+\s*,\s*([0-9.]+)\s*\)/.exec(shadowValue);
  if (!match) {
    throw new Error(`Expected rgba() shadow value, got "${shadowValue}"`);
  }
  return Number.parseFloat(match[1]);
}

describe("Theme WCAG AA contrast matrix", () => {
  for (const mode of ["light", "dark"] as const) {
    test(`${mode} mode meets >= 4.5:1 across all 5 surfaces × 7 semantic foregrounds`, () => {
      const palette = themeJson.cssVars[mode] as Record<string, unknown>;
      const failures: string[] = [];

      for (const fg of SEMANTIC_FOREGROUNDS) {
        const fgHex = palette[fg];
        expect(typeof fgHex).toBe("string");
        for (const surface of SURFACES) {
          const bgHex = palette[surface];
          expect(typeof bgHex).toBe("string");
          const ratio = contrastRatio(fgHex as string, bgHex as string);
          if (ratio < WCAG_AA_NORMAL_TEXT) {
            failures.push(
              `${mode}.${fg} (${fgHex}) on ${surface} (${bgHex}) = ${ratio.toFixed(2)}:1`,
            );
          }
        }
      }

      expect(failures).toEqual([]);
    });

    test(`${mode} mode muted-foreground meets >= 4.5:1 across all 5 surfaces`, () => {
      const palette = themeJson.cssVars[mode] as Record<string, unknown>;
      const mutedFg = palette["muted-foreground"] as string;
      for (const surface of SURFACES) {
        const ratio = contrastRatio(mutedFg, palette[surface] as string);
        expect(ratio).toBeGreaterThanOrEqual(WCAG_AA_NORMAL_TEXT);
      }
    });
  }

  test("calibrated Light and Dark tokens match ZC-01 targets", () => {
    expect(themeJson.cssVars.light["ink-tertiary"]).toBe("#666666");
    expect(themeJson.cssVars.light.cobalt).toBe("#0066DD");
    expect(themeJson.cssVars.light.added).toBe("#166B32");
    expect(themeJson.cssVars.light.destructive).toBe("#C92A2A");
    expect(themeJson.cssVars.dark["ink-tertiary"]).toBe("#8E8E99");
  });

  test("nsh.json tone-s/m/l shadows stay restrained for light and dark surfaces", () => {
    const shadows = nshConfig.tailwind.shadow;
    const alphaS = extractShadowAlpha(shadows["tone-s"]);
    const alphaM = extractShadowAlpha(shadows["tone-m"]);
    const alphaL = extractShadowAlpha(shadows["tone-l"]);

    expect(alphaS).toBeGreaterThanOrEqual(0.05);
    expect(alphaS).toBeLessThanOrEqual(0.09);
    expect(alphaM).toBeGreaterThanOrEqual(0.11);
    expect(alphaM).toBeLessThanOrEqual(0.16);
    expect(alphaL).toBeGreaterThanOrEqual(0.18);
    expect(alphaL).toBeLessThanOrEqual(0.24);
    expect(alphaS).toBeLessThan(alphaM);
    expect(alphaM).toBeLessThan(alphaL);
  });

  test("all 3 Theme Packs × Light/Dark × 5 surfaces × 7 semantic foregrounds + muted-foreground meet WCAG AA >= 4.5:1", () => {
    const failures: string[] = [];
    for (const pack of THEME_PACK_SLUGS) {
      const built = buildRuntimeTheme(DEFAULT_TYPOGRAPHY, pack, "default");
      for (const mode of ["light", "dark"] as const) {
        const palette = built.cssVars[mode] as Record<string, unknown>;
        for (const fg of [...SEMANTIC_FOREGROUNDS, "muted-foreground"] as const) {
          const fgHex = palette[fg] as string;
          for (const surface of SURFACES) {
            const bgHex = palette[surface] as string;
            const ratio = contrastRatio(fgHex, bgHex);
            if (ratio < WCAG_AA_NORMAL_TEXT) {
              failures.push(
                `${pack}.${mode}.${fg} (${fgHex}) on ${surface} (${bgHex}) = ${ratio.toFixed(2)}:1`,
              );
            }
          }
        }
      }
    }
    expect(failures).toEqual([]);
  });

  test("all 7 Accent Colors × 3 Theme Packs × Light/Dark meet WCAG AA >= 4.5:1 for primary-foreground/primary AND primary-on-surfaces", () => {
    const failures: string[] = [];
    for (const pack of THEME_PACK_SLUGS) {
      for (const accent of ACCENT_COLOR_ORDER) {
        const built = buildRuntimeTheme(DEFAULT_TYPOGRAPHY, pack, accent);
        for (const mode of ["light", "dark"] as const) {
          const palette = built.cssVars[mode] as Record<string, unknown>;
          const primaryHex = palette.primary as string;
          const primaryFgHex = palette["primary-foreground"] as string;
          const btnRatio = contrastRatio(primaryFgHex, primaryHex);
          if (btnRatio < WCAG_AA_NORMAL_TEXT) {
            failures.push(
              `${pack}/${accent}.${mode} primary-fg (${primaryFgHex}) on primary (${primaryHex}) = ${btnRatio.toFixed(2)}:1`,
            );
          }
          for (const surface of SURFACES) {
            const bgHex = palette[surface] as string;
            const textRatio = contrastRatio(primaryHex, bgHex);
            if (textRatio < WCAG_AA_NORMAL_TEXT) {
              failures.push(
                `${pack}/${accent}.${mode} primary (${primaryHex}) on ${surface} (${bgHex}) = ${textRatio.toFixed(2)}:1`,
              );
            }
          }
        }
      }
    }
    expect(failures).toEqual([]);
  });

  test("explicit accent palettes lock exact Light/Dark contract hexes and never mutate semantic status tokens", () => {
    expect(ACCENT_PALETTES.monochrome.light.fill).toBe("#15171C");
    expect(ACCENT_PALETTES.monochrome.dark.fill).toBe("#F2F2F5");
    expect(ACCENT_PALETTES.cobalt.light.fill).toBe("#0066DD");
    expect(ACCENT_PALETTES.cobalt.dark.fill).toBe("#4099FF");
    expect(ACCENT_PALETTES.indigo.light.fill).toBe("#4F46E5");
    expect(ACCENT_PALETTES.indigo.dark.fill).toBe("#818CF8");
    expect(ACCENT_PALETTES.emerald.light.fill).toBe("#157347");
    expect(ACCENT_PALETTES.emerald.dark.fill).toBe("#34C77B");
    expect(ACCENT_PALETTES.terracotta.light.fill).toBe("#B84A32");
    expect(ACCENT_PALETTES.terracotta.dark.fill).toBe("#E57A61");
    expect(ACCENT_PALETTES.rose.light.fill).toBe("#BE185D");
    expect(ACCENT_PALETTES.rose.dark.fill).toBe("#F472B6");

    for (const pack of THEME_PACK_SLUGS) {
      const base = buildRuntimeTheme(DEFAULT_TYPOGRAPHY, pack, "default");
      for (const accent of EXPLICIT_ACCENT_COLORS) {
        const overridden = buildRuntimeTheme(DEFAULT_TYPOGRAPHY, pack, accent);
        for (const mode of ["light", "dark"] as const) {
          for (const semanticKey of SEMANTIC_STATUS_TOKEN_KEYS) {
            expect(overridden.cssVars[mode]?.[semanticKey]).toBe(base.cssVars[mode]?.[semanticKey]);
          }
        }
      }
    }
  });
});
