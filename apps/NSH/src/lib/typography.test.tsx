/**
 * Unit & headless UI tests for:
 * 1. Semantic file-type icon resolution (`resolveFileIconKind`)
 * 2. Runtime typography scaling, clamping, theme token generation, and `setTheme` acceptance
 * 3. `TypographySettingsPane` typography controls, live computed styles, zero-jargon preview, and Reset behavior
 */
import { token } from "nsh";
import { describe, expect, open, test } from "nsh/test";
import nshConfig from "../../nsh.json";
import themeJson from "../../theme.json";
import { FILE_ICON_ASSETS, resolveFileIconKind } from "../ui/FileTypeIcon";
import { canonicalizeSettingsSection } from "./store/navigation";
import {
  applyTypographyTheme,
  buildRuntimeTheme,
  calibrateFontWeight,
  DEFAULT_TYPOGRAPHY,
  HEADING_FONT_WEIGHT_MAX,
  HEADING_FONT_WEIGHT_MIN,
  isDefaultTypography,
  resolveDiffLineHeight,
  resolveFontWeightScale,
  resolveMonoFontFamily,
  resolveSansFontFamily,
  resolveTerminalLineHeight,
  sanitizeTypographyPrefs,
  sanitizeUiFontPreset,
  UI_FONT_PRESET_OPTIONS,
  UI_FONT_SIZE_MAX,
  UI_FONT_SIZE_MIN,
  UI_FONT_WEIGHT_MAX,
  UI_FONT_WEIGHT_MIN,
  type UiFontPreset,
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
    expect(UI_FONT_SIZE_MIN).toBe(12);
    expect(UI_FONT_SIZE_MAX).toBe(20);
    expect(sanitized.sansFamily).toBe("harmony");
    expect(sanitized.monoFamily).toBe("system");
    expect(sanitized.uiFontSize).toBe(20);
    expect(sanitized.uiFontWeight).toBe(450);
    expect(sanitized.headingFontWeight).toBe(400);
    expect(sanitized.lineHeight).toBe("normal");
    expect(sanitized.codeFontSize).toBe(11);
    expect(sanitized.terminalFontSize).toBe(18);

    const lowSanitized = sanitizeTypographyPrefs({ uiFontSize: 6 });
    expect(lowSanitized.uiFontSize).toBe(12);
  });

  test("applies ZCode-style linear offset scaling across 12px/14px/18px/20px with min floors and independent code/terminal sizes", () => {
    const cases: readonly {
      base: number;
      expected: Record<string, [string, string]>;
    }[] = [
      {
        base: 12,
        expected: {
          "text-xs": ["10px", "16px"],
          "text-sm": ["11px", "18px"],
          "text-base": ["12px", "20px"],
          "text-lg": ["14px", "22px"],
          "text-xl": ["16px", "24px"],
          "text-2xl": ["20px", "28px"],
          "text-3xl": ["24px", "32px"],
          "text-4xl": ["30px", "38px"],
        },
      },
      {
        base: 14,
        expected: {
          "text-xs": ["12px", "18px"],
          "text-sm": ["13px", "20px"],
          "text-base": ["14px", "22px"],
          "text-lg": ["16px", "24px"],
          "text-xl": ["18px", "26px"],
          "text-2xl": ["22px", "30px"],
          "text-3xl": ["26px", "34px"],
          "text-4xl": ["32px", "40px"],
        },
      },
      {
        base: 18,
        expected: {
          "text-xs": ["16px", "22px"],
          "text-sm": ["17px", "24px"],
          "text-base": ["18px", "26px"],
          "text-lg": ["20px", "28px"],
          "text-xl": ["22px", "30px"],
          "text-2xl": ["26px", "34px"],
          "text-3xl": ["30px", "38px"],
          "text-4xl": ["36px", "44px"],
        },
      },
      {
        base: 20,
        expected: {
          "text-xs": ["18px", "24px"],
          "text-sm": ["19px", "26px"],
          "text-base": ["20px", "28px"],
          "text-lg": ["22px", "30px"],
          "text-xl": ["24px", "32px"],
          "text-2xl": ["28px", "36px"],
          "text-3xl": ["32px", "40px"],
          "text-4xl": ["38px", "46px"],
        },
      },
    ];

    for (const tc of cases) {
      const prefs = sanitizeTypographyPrefs({
        ...DEFAULT_TYPOGRAPHY,
        uiFontSize: tc.base,
        codeFontSize: 13,
        terminalFontSize: 12,
      });
      const built = buildRuntimeTheme(prefs);
      for (const [token, [size, lh]] of Object.entries(tc.expected)) {
        expect(built.cssVars.theme?.[token]).toBe(size);
        expect(built.cssVars.theme?.[`${token}--line-height`]).toBe(lh);
      }
      // Code and terminal sizes stay decoupled from uiFontSize
      expect(prefs.codeFontSize).toBe(13);
      expect(prefs.terminalFontSize).toBe(12);
      expect(resolveDiffLineHeight(prefs)).toBe(20);
      expect(resolveTerminalLineHeight(prefs)).toBe(18);
    }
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
    expect(theme.cssVars.theme?.["text-base--line-height"]).toBe("28px");
    expect(theme.cssVars.theme?.["text-2xl"]).toBe("24px");
    expect(theme.cssVars.theme?.["text-2xl--line-height"]).toBe("37px");
    expect(theme.cssVars.theme?.["font-sans"]).toBe(resolveSansFontFamily("system"));
    expect(theme.cssVars.theme?.["font-mono"]).toBe(resolveMonoFontFamily("system"));
    expect(theme.cssVars.theme?.["font-weight-normal"]).toBe(500);
    expect(theme.cssVars.theme?.["font-weight-medium"]).toBe(625);
    expect(theme.cssVars.theme?.["font-weight-semibold"]).toBe(750);
    expect(theme.cssVars.theme?.["font-weight-bold"]).toBe(850);
    expect(theme.cssVars.light?.["background"]).toBe("#FFFFFF");
    expect(theme.cssVars.dark?.["background"]).toBe(themeJson.cssVars.dark.background);
    expect(theme.cssVars.dark?.["ink-tertiary"]).toBe("#8E8E99");
    expect(theme.cssVars.dark?.["syntax-keyword"]).toBe("#A888F2");
    expect(resolveTerminalLineHeight(custom)).toBeGreaterThan(14);
    expect(resolveDiffLineHeight(custom)).toBeGreaterThan(15);

    expect(() => applyTypographyTheme(custom)).not.toThrow();
    expect(() => applyTypographyTheme(DEFAULT_TYPOGRAPHY)).not.toThrow();
  });

  test("resolves all 5 Tone UI font presets and transparently migrates legacy bundled -> harmony", () => {
    expect(UI_FONT_PRESET_OPTIONS.map((o) => o.value)).toEqual([
      "harmony",
      "oppo",
      "misans",
      "system",
      "mono",
    ]);

    // Legacy "bundled" migrates transparently to "harmony"
    expect(sanitizeUiFontPreset("bundled")).toBe("harmony");
    const migrated = sanitizeTypographyPrefs({ sansFamily: "bundled" });
    expect(migrated.sansFamily).toBe("harmony");
    expect(isDefaultTypography(migrated)).toBe(true);
    expect(resolveSansFontFamily("bundled")).toBe(resolveSansFontFamily("harmony"));

    const expectedSubstrings: Record<UiFontPreset, string> = {
      harmony: "'HarmonyOS Sans SC'",
      oppo: "'OPPO Sans 4.0'",
      misans: "'MiSans VF'",
      system: "'PingFang SC'",
      mono: "'IBM Plex Mono'",
    };

    for (const preset of ["harmony", "oppo", "misans", "system", "mono"] as const) {
      const sanitized = sanitizeTypographyPrefs({ sansFamily: preset });
      expect(sanitized.sansFamily).toBe(preset);
      const stack = resolveSansFontFamily(preset);
      expect(stack).toContain(expectedSubstrings[preset]);
      const built = buildRuntimeTheme(sanitized);
      expect(built.cssVars.theme?.["font-sans"]).toBe(stack);
    }

    // Primary CJK typeface leads each CJK preset so Latin, digits, and Han glyphs share one weight curve
    expect(resolveSansFontFamily("harmony").startsWith("'HarmonyOS Sans SC'")).toBe(true);
    expect(resolveSansFontFamily("oppo").startsWith("'OPPO Sans 4.0'")).toBe(true);
    expect(resolveSansFontFamily("misans").startsWith("'MiSans VF'")).toBe(true);

    // theme.json SSOT matches default buildRuntimeTheme (HarmonyOS Sans SC + standard 400/500/600/700 weights)
    const defaultBuilt = buildRuntimeTheme(DEFAULT_TYPOGRAPHY);
    expect(themeJson.cssVars.theme["font-sans"]).toBe(defaultBuilt.cssVars.theme?.["font-sans"]);
    expect(themeJson.cssVars.theme["font-mono"]).toBe(defaultBuilt.cssVars.theme?.["font-mono"]);
    expect(themeJson.cssVars.theme["font-weight-normal"]).toBe(400);
    expect(themeJson.cssVars.theme["font-weight-medium"]).toBe(500);
    expect(themeJson.cssVars.theme["font-weight-semibold"]).toBe(600);
    expect(themeJson.cssVars.theme["font-weight-bold"]).toBe(700);
    for (const weightToken of [
      "font-weight-normal",
      "font-weight-medium",
      "font-weight-semibold",
      "font-weight-bold",
    ] as const) {
      expect(themeJson.cssVars.theme[weightToken]).toBe(defaultBuilt.cssVars.theme?.[weightToken]);
    }
    for (const token of [
      "text-xs",
      "text-sm",
      "text-base",
      "text-lg",
      "text-xl",
      "text-2xl",
      "text-3xl",
      "text-4xl",
    ] as const) {
      expect(themeJson.cssVars.theme[token]).toBe(defaultBuilt.cssVars.theme?.[token]);
      expect(themeJson.cssVars.theme[`${token}--line-height`]).toBe(
        defaultBuilt.cssVars.theme?.[`${token}--line-height`],
      );
    }

    // Monotonic font-weight ladder never collapses medium === semibold
    const wNormal = Number(defaultBuilt.cssVars.theme?.["font-weight-normal"]);
    const wMedium = Number(defaultBuilt.cssVars.theme?.["font-weight-medium"]);
    const wSemibold = Number(defaultBuilt.cssVars.theme?.["font-weight-semibold"]);
    const wBold = Number(defaultBuilt.cssVars.theme?.["font-weight-bold"]);
    expect(wNormal).toBeLessThan(wMedium);
    expect(wMedium).toBeLessThan(wSemibold);
    expect(wSemibold).toBeLessThan(wBold);
  });

  test("preserves standard 400/500/600/700 for default HarmonyOS/OPPO/System/Mono while calibrating manual MiSans VF onto 330/400/490/600", () => {
    // Exact MiSans VF calibration targets when manually selected
    expect(calibrateFontWeight(400, "misans")).toBe(330);
    expect(calibrateFontWeight(500, "misans")).toBe(400);
    expect(calibrateFontWeight(600, "misans")).toBe(490);
    expect(calibrateFontWeight(700, "misans")).toBe(600);
    expect(calibrateFontWeight(400, "bundled")).toBe(400);

    // Default HarmonyOS Sans SC weight ladder uses standard CSS weights
    const defaultScale = resolveFontWeightScale(DEFAULT_TYPOGRAPHY);
    expect(defaultScale).toEqual({ normal: 400, medium: 500, semibold: 600, bold: 700 });

    // Manual MiSans VF weight ladder calibrates onto MiSans VF real wght axis
    const misansScale = resolveFontWeightScale({ ...DEFAULT_TYPOGRAPHY, sansFamily: "misans" });
    expect(misansScale).toEqual({ normal: 330, medium: 400, semibold: 490, bold: 600 });

    // Non-MiSans presets use standard CSS weights (400/500/600/700)
    for (const preset of ["harmony", "oppo", "system", "mono"] as const) {
      expect(calibrateFontWeight(400, preset)).toBe(400);
      expect(calibrateFontWeight(500, preset)).toBe(500);
      expect(calibrateFontWeight(600, preset)).toBe(600);
      expect(calibrateFontWeight(700, preset)).toBe(700);

      const scale = resolveFontWeightScale({ ...DEFAULT_TYPOGRAPHY, sansFamily: preset });
      expect(scale).toEqual({ normal: 400, medium: 500, semibold: 600, bold: 700 });

      const built = buildRuntimeTheme({ ...DEFAULT_TYPOGRAPHY, sansFamily: preset });
      expect(built.cssVars.theme?.["font-weight-normal"]).toBe(400);
      expect(built.cssVars.theme?.["font-weight-medium"]).toBe(500);
      expect(built.cssVars.theme?.["font-weight-semibold"]).toBe(600);
      expect(built.cssVars.theme?.["font-weight-bold"]).toBe(700);
    }

    // Live NSH runtime `setTheme(null)` <-> `setTheme(built)` consistency via `token()`
    applyTypographyTheme(DEFAULT_TYPOGRAPHY);
    expect(token("font-weight-normal")).toBe(400);
    expect(token("font-weight-medium")).toBe(500);
    expect(token("font-weight-semibold")).toBe(600);
    expect(token("font-weight-bold")).toBe(700);

    applyTypographyTheme({ ...DEFAULT_TYPOGRAPHY, sansFamily: "misans" });
    expect(token("font-weight-normal")).toBe(330);
    expect(token("font-weight-medium")).toBe(400);
    expect(token("font-weight-semibold")).toBe(490);
    expect(token("font-weight-bold")).toBe(600);

    applyTypographyTheme({ ...DEFAULT_TYPOGRAPHY, sansFamily: "oppo" });
    expect(token("font-weight-normal")).toBe(400);
    expect(token("font-weight-semibold")).toBe(600);

    applyTypographyTheme(DEFAULT_TYPOGRAPHY);
    expect(token("font-weight-normal")).toBe(400);
    expect(token("font-weight-medium")).toBe(500);
    expect(token("font-weight-semibold")).toBe(600);
    expect(token("font-weight-bold")).toBe(700);

    // Strict monotonicity across every slider combination and font preset
    for (const preset of ["harmony", "oppo", "misans", "system", "mono"] as const) {
      let prevNormal = 0;
      for (let bw = UI_FONT_WEIGHT_MIN; bw <= UI_FONT_WEIGHT_MAX; bw += 50) {
        const s = resolveFontWeightScale({
          sansFamily: preset,
          uiFontWeight: bw,
          headingFontWeight: DEFAULT_TYPOGRAPHY.headingFontWeight,
        });
        expect(s.normal).toBeGreaterThan(prevNormal);
        prevNormal = s.normal;

        let prevSemibold = 0;
        for (let hw = HEADING_FONT_WEIGHT_MIN; hw <= HEADING_FONT_WEIGHT_MAX; hw += 50) {
          const combo = resolveFontWeightScale({
            sansFamily: preset,
            uiFontWeight: bw,
            headingFontWeight: hw,
          });
          expect(combo.normal).toBeLessThan(combo.medium);
          expect(combo.medium).toBeLessThan(combo.semibold);
          expect(combo.semibold).toBeLessThan(combo.bold);
          expect(combo.semibold).toBeGreaterThanOrEqual(prevSemibold);
          prevSemibold = combo.semibold;
        }
      }
    }
  });
});

describe("TypographySettingsPane typography controls", () => {
  test("canonicalizes typography section and fonts/font aliases", () => {
    expect(canonicalizeSettingsSection("typography")).toBe("typography");
    expect(canonicalizeSettingsSection("fonts")).toBe("typography");
    expect(canonicalizeSettingsSection("font")).toBe("typography");
  });

  test("updates font size, body/heading weights, line-height, and mono preset live and resets to defaults", async () => {
    const app = await open("../views/settings/AppearanceTestHarness.tsx", DESKTOP_VIEWPORT);

    expect(app.texts()).toContain("size:14|bw:400|hw:500|lh:normal|sans:harmony|mono:bundled");
    const joinedInitial = app.texts().join(" ");
    // Editorial specimen preview has zero developer jargon
    expect(joinedInitial).toContain("清晨纪要 · 产品设计评审");
    expect(joinedInitial).toContain("今天 09:30 · 个人空间");
    expect(joinedInitial).toContain('git commit -m "refine typography"');
    expect(joinedInitial).not.toContain("buildRuntimeTheme");
    expect(joinedInitial).not.toContain("text-lg (");
    expect(joinedInitial).not.toContain("状态徽标");

    const initialProbe = app.spanStyle("text:probe-normal");
    const initialPreviewBody = app.spanStyle(
      "text:清晰的字号层次与克制的留白，让中英文混排与长文档阅读始终舒适自然。Typography adapts live across views.",
    );
    expect(initialProbe.fontSize).toBe(14);
    expect(initialProbe.lineHeight).toBe(22);
    expect(initialPreviewBody.fontSize).toBe(14);
    expect(initialPreviewBody.fontWeight).toBe(400);

    // Switch between Tone UI CJK font presets (OPPO Sans 4.0, MiSans VF, back to default HarmonyOS Sans)
    await app.press("id:typography-sans-opt-oppo");
    await app.waitFor("text:size:14|bw:400|hw:500|lh:normal|sans:oppo|mono:bundled");
    await app.press("id:typography-sans-opt-misans");
    await app.waitFor("text:size:14|bw:400|hw:500|lh:normal|sans:misans|mono:bundled");
    await app.press("id:typography-sans-opt-harmony");
    await app.waitFor("text:size:14|bw:400|hw:500|lh:normal|sans:harmony|mono:bundled");

    // Bump UI font size (+1 -> 15px), body weight (+50 -> 450), heading weight (+50 -> 550), line-height -> relaxed, mono -> system
    await app.press("id:typography-ui-size-slider-inc");
    await app.press("id:typography-body-weight-slider-inc");
    await app.press("id:typography-heading-weight-slider-inc");
    await app.press("id:typography-lh-relaxed");
    await app.press("id:typography-mono-opt-system");

    await app.waitFor("text:size:15|bw:450|hw:550|lh:relaxed|sans:harmony|mono:system");

    const updatedProbe = app.spanStyle("text:probe-normal");
    const updatedSemibold = app.spanStyle("text:probe-semibold");
    const updatedPreviewBody = app.spanStyle(
      "text:清晰的字号层次与克制的留白，让中英文混排与长文档阅读始终舒适自然。Typography adapts live across views.",
    );
    const updatedPreviewHeading = app.spanStyle("text:清晨纪要 · 产品设计评审");

    expect(updatedProbe.fontSize).toBe(15);
    expect(updatedProbe.lineHeight).toBe(26);
    expect(updatedSemibold.fontSize).toBe(19);
    expect(updatedPreviewBody.fontSize).toBe(15);
    expect(updatedPreviewBody.fontWeight).toBe(450);
    expect(updatedPreviewHeading.fontSize).toBe(17);
    expect(updatedPreviewHeading.fontWeight).toBe(550);

    // Reset button appears when customized and restores defaults
    await app.waitFor("id:typography-reset-btn");
    await app.press("id:typography-reset-btn");
    await app.waitFor("text:size:14|bw:400|hw:500|lh:normal|sans:harmony|mono:bundled");

    const resetProbe = app.spanStyle("text:probe-normal");
    expect(resetProbe.fontSize).toBe(14);
    expect(resetProbe.lineHeight).toBe(22);
  });

  test("renders Accent Color swatches and Active Theme Pack summary, switches accent live without clobbering font size, and jumps to Plugins Themes tab", async () => {
    const app = await open("../views/settings/AppearanceTestHarness.tsx", DESKTOP_VIEWPORT);

    await app.waitFor("id:appearance-accent-row");
    await app.waitFor("id:appearance-accent-swatches");
    await app.waitFor("id:appearance-accent-preview");
    await app.waitFor("id:appearance-theme-pack-row");
    await app.waitFor("id:appearance-active-theme-pack-badge");
    await app.waitFor("id:appearance-open-theme-plugins-btn");

    for (const id of ["default", "monochrome", "cobalt", "indigo", "emerald", "terracotta", "rose"]) {
      await app.waitFor(`id:accent-swatch-${id}`);
    }

    // Bump font size, then pick Emerald accent -> font size stays 15px
    await app.press("id:typography-ui-size-slider-inc");
    await app.waitFor("text:size:15|bw:400|hw:500|lh:normal|sans:harmony|mono:bundled");

    await app.press("id:accent-swatch-emerald");
    await app.waitFor("text:pack:tone-paper-light|accent:emerald|route:home::");
    expect(app.texts()).toContain("size:15|bw:400|hw:500|lh:normal|sans:harmony|mono:bundled");

    // Switch to Cobalt and back to Follow Theme
    await app.press("id:accent-swatch-cobalt");
    await app.waitFor("text:pack:tone-paper-light|accent:cobalt|route:home::");

    await app.press("id:accent-swatch-default");
    await app.waitFor("text:pack:tone-paper-light|accent:default|route:home::");

    // Quick jump button routes to Settings -> Plugins (Themes tab)
    await app.press("id:appearance-open-theme-plugins-btn");
    await app.waitFor("text:pack:tone-paper-light|accent:default|route:settings:plugins:theme");
  });
});

describe("Theme WCAG AA contrast and restrained shadows (ZC-01)", () => {
  const SURFACES = ["background", "surface", "sidebar", "card", "popover"] as const;
  const FOREGROUNDS = [
    "foreground",
    "ink-secondary",
    "ink-tertiary",
    "cobalt",
    "added",
    "destructive",
    "attention",
  ] as const;

  const hexLum = (hex: string): number => {
    const cleaned = hex.trim().replace(/^#/, "");
    const [r, g, b] = [0, 2, 4].map((offset) => {
      const c = Number.parseInt(cleaned.slice(offset, offset + 2), 16) / 255;
      return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };

  test("enforces >= 4.5:1 across Light/Dark × 5 surfaces × 7 semantic foregrounds", () => {
    for (const mode of ["light", "dark"] as const) {
      const palette = themeJson.cssVars[mode] as Record<string, unknown>;
      for (const fg of FOREGROUNDS) {
        for (const surface of SURFACES) {
          const l1 = hexLum(palette[fg] as string);
          const l2 = hexLum(palette[surface] as string);
          const ratio = (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
          expect(ratio).toBeGreaterThanOrEqual(4.5);
        }
      }
    }
    expect(nshConfig.tailwind.shadow["tone-s"]).toContain("0.07");
    expect(nshConfig.tailwind.shadow["tone-m"]).toContain("0.14");
    expect(nshConfig.tailwind.shadow["tone-l"]).toContain("0.22");
  });
});
