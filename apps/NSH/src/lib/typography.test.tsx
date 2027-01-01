/**
 * Unit & headless UI tests for:
 * 1. Semantic file-type icon resolution (`resolveFileIconKind`)
 * 2. Runtime typography scaling, clamping, theme token generation, and `setTheme` acceptance
 * 3. `AppearanceSettingsPane` typography controls, live computed styles, and Reset behavior
 */
import { describe, expect, open, test } from "nsh/test";
import themeJson from "../../theme.json";
import { FILE_ICON_ASSETS, resolveFileIconKind } from "../ui/FileTypeIcon";
import {
  applyTypographyTheme,
  buildRuntimeTheme,
  DEFAULT_TYPOGRAPHY,
  isDefaultTypography,
  resolveDiffLineHeight,
  resolveMonoFontFamily,
  resolveSansFontFamily,
  resolveTerminalLineHeight,
  sanitizeTypographyPrefs,
} from "./typography";

const DESKTOP_VIEWPORT = { width: 1280, height: 960, locale: "zh-Hans-CN" as const };

describe("FileTypeIcon resolution", () => {
  test("resolves directories, major code/doc/media extensions, dotfiles, and unknown fallbacks", () => {
    expect(resolveFileIconKind("src", true)).toBe("folder");
    expect(resolveFileIconKind("nested/dir/", false)).toBe("folder");
    expect(resolveFileIconKind("src/App.TSX")).toBe("typescript");
    expect(resolveFileIconKind("index.mts")).toBe("typescript");
    expect(resolveFileIconKind("script.mjs")).toBe("javascript");
    expect(resolveFileIconKind("lib.rs")).toBe("rust");
    expect(resolveFileIconKind("train.py")).toBe("python");
    expect(resolveFileIconKind("main.go")).toBe("go");
    expect(resolveFileIconKind("go.mod")).toBe("go");
    expect(resolveFileIconKind("package.json")).toBe("json");
    expect(resolveFileIconKind("Cargo.toml")).toBe("config");
    expect(resolveFileIconKind(".env.local")).toBe("config");
    expect(resolveFileIconKind(".gitignore")).toBe("config");
    expect(resolveFileIconKind("README.MD")).toBe("markdown");
    expect(resolveFileIconKind("index.html")).toBe("web");
    expect(resolveFileIconKind("styles.scss")).toBe("web");
    expect(resolveFileIconKind("Makefile")).toBe("shell");
    expect(resolveFileIconKind("Dockerfile.prod")).toBe("shell");
    expect(resolveFileIconKind("deploy.sh")).toBe("shell");
    expect(resolveFileIconKind("schema.sql")).toBe("sql");
    expect(resolveFileIconKind("metrics.csv")).toBe("table");
    expect(resolveFileIconKind("hero.webp")).toBe("image");
    expect(resolveFileIconKind("spec.pdf")).toBe("pdf");
    expect(resolveFileIconKind("release.tar.gz")).toBe("archive");
    expect(resolveFileIconKind("mystery.bin")).toBe("file");
    expect(resolveFileIconKind("")).toBe("file");

    expect(Object.keys(FILE_ICON_ASSETS).length).toBe(17);
  });
});

describe("Runtime typography engine", () => {
  test("clamps out-of-range values and snaps weights to 50-step increments", () => {
    const sanitized = sanitizeTypographyPrefs({
      sansFamily: "invalid",
      monoFamily: "system",
      uiFontSize: 99,
      uiFontWeight: 472,
      headingFontWeight: 200,
      lineHeight: "bogus",
      codeFontSize: 4,
      terminalFontSize: 40,
    });
    expect(sanitized.sansFamily).toBe("bundled");
    expect(sanitized.monoFamily).toBe("system");
    expect(sanitized.uiFontSize).toBe(18);
    expect(sanitized.uiFontWeight).toBe(450);
    expect(sanitized.headingFontWeight).toBe(400);
    expect(sanitized.lineHeight).toBe("normal");
    expect(sanitized.codeFontSize).toBe(11);
    expect(sanitized.terminalFontSize).toBe(18);
  });

  test("scales text-* sizes, line-heights, font stacks, and weights cleanly in buildRuntimeTheme", () => {
    const custom = sanitizeTypographyPrefs({
      ...DEFAULT_TYPOGRAPHY,
      sansFamily: "system",
      monoFamily: "system",
      uiFontSize: 16,
      uiFontWeight: 500,
      headingFontWeight: 650,
      lineHeight: "relaxed",
      codeFontSize: 15,
      terminalFontSize: 14,
    });
    expect(isDefaultTypography(DEFAULT_TYPOGRAPHY)).toBe(true);
    expect(isDefaultTypography(custom)).toBe(false);

    const theme = buildRuntimeTheme(custom);
    expect(theme.cssVars.theme?.["text-base"]).toBe("16px");
    expect(theme.cssVars.theme?.["text-base--line-height"]).toBe("29px");
    expect(theme.cssVars.theme?.["font-sans"]).toBe(resolveSansFontFamily("system"));
    expect(theme.cssVars.theme?.["font-mono"]).toBe(resolveMonoFontFamily("system"));
    expect(theme.cssVars.theme?.["font-weight-normal"]).toBe(500);
    expect(theme.cssVars.theme?.["font-weight-semibold"]).toBe(650);
    expect(theme.cssVars.light?.["background"]).toBe("#FFFFFF");
    expect(theme.cssVars.dark?.["background"]).toBe("#161616");
    expect(theme.cssVars.dark?.["syntax-keyword"]).toBe("#A888F2");
    expect(resolveTerminalLineHeight(custom)).toBeGreaterThan(14);
    expect(resolveDiffLineHeight(custom)).toBeGreaterThan(15);

    expect(() => applyTypographyTheme(custom)).not.toThrow();
    expect(() => applyTypographyTheme(DEFAULT_TYPOGRAPHY)).not.toThrow();
  });
});

function hexToRelativeLuminance(hex: string): number {
  const normalized = hex.replace(/^#/, "");
  const r = parseInt(normalized.slice(0, 2), 16) / 255;
  const g = parseInt(normalized.slice(2, 4), 16) / 255;
  const b = parseInt(normalized.slice(4, 6), 16) / 255;
  const linearize = (c: number) =>
    c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
  return 0.2126 * linearize(r) + 0.7152 * linearize(g) + 0.0722 * linearize(b);
}

function wcagContrastRatio(fgHex: string, bgHex: string): number {
  const l1 = hexToRelativeLuminance(fgHex);
  const l2 = hexToRelativeLuminance(bgHex);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

describe("Theme WCAG AA contrast (ZC-01)", () => {
  const surfaces = ["background", "surface", "sidebar", "card", "popover"] as const;
  const foregrounds = [
    "foreground",
    "ink-secondary",
    "ink-tertiary",
    "cobalt",
    "added",
    "destructive",
    "attention",
  ] as const;

  test("all 7 semantic foregrounds meet >= 4.5:1 across 5 surfaces in Light and Dark", () => {
    for (const mode of ["light", "dark"] as const) {
      const palette = themeJson.cssVars[mode] as unknown as Record<string, string>;
      for (const surface of surfaces) {
        const bg = palette[surface];
        expect(typeof bg).toBe("string");
        for (const fgKey of foregrounds) {
          const fg = palette[fgKey];
          expect(typeof fg).toBe("string");
          const ratio = wcagContrastRatio(fg, bg);
          expect(ratio).toBeGreaterThanOrEqual(4.5);
        }
      }
    }
  });
});

describe("AppearanceSettingsPane typography controls", () => {
  test("updates font size, body/heading weights, line-height live and resets to defaults", async () => {
    const app = await open("../views/settings/AppearanceTestHarness.tsx", DESKTOP_VIEWPORT);

    expect(app.texts()).toContain("size:14|bw:400|hw:500|lh:normal|sans:bundled");
    const initialProbe = app.spanStyle("text:probe-normal");
    const initialPreviewBody = app.spanStyle(
      "text:清晰克制的字号与可变字重，让中英文混排与长文档阅读始终舒适。Typography adapts live across views.",
    );
    expect(initialProbe.fontSize).toBe(14);
    expect(initialProbe.lineHeight).toBe(22);
    expect(initialPreviewBody.fontSize).toBe(14);
    expect(initialPreviewBody.fontWeight).toBe(400);

    // Bump UI font size (+1 -> 15px), body weight (+50 -> 450), heading weight (+50 -> 550), line-height -> relaxed
    await app.press("id:typography-ui-size-slider-inc");
    await app.press("id:typography-body-weight-slider-inc");
    await app.press("id:typography-heading-weight-slider-inc");
    await app.press("id:typography-lh-relaxed");

    await app.waitFor("text:size:15|bw:450|hw:550|lh:relaxed|sans:bundled");

    const updatedProbe = app.spanStyle("text:probe-normal");
    const updatedSemibold = app.spanStyle("text:probe-semibold");
    const updatedPreviewBody = app.spanStyle(
      "text:清晰克制的字号与可变字重，让中英文混排与长文档阅读始终舒适。Typography adapts live across views.",
    );
    const updatedPreviewHeading = app.spanStyle("text:FDBase 工作区排版预览");

    expect(updatedProbe.fontSize).toBe(15);
    expect(updatedProbe.lineHeight).toBe(27);
    expect(updatedSemibold.fontSize).toBe(19);
    expect(updatedPreviewBody.fontSize).toBe(15);
    expect(updatedPreviewBody.fontWeight).toBe(450);
    expect(updatedPreviewHeading.fontWeight).toBe(550);

    // Reset button appears when customized and restores defaults
    await app.waitFor("id:typography-reset-btn");
    await app.press("id:typography-reset-btn");
    await app.waitFor("text:size:14|bw:400|hw:500|lh:normal|sans:bundled");

    const resetProbe = app.spanStyle("text:probe-normal");
    expect(resetProbe.fontSize).toBe(14);
    expect(resetProbe.lineHeight).toBe(22);
  });
});
