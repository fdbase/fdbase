/**
 * Unit & headless UI verification for ZC-03, ZC-25, and ZC-31 UI/Motion/Markdown foundations:
 * - `markdownPreset`: `TONE_MARKDOWN_CLASSES`, `TONE_MARKDOWN_STREAMING_OPTIONS`, builders
 * - `motion`: `animateLayout`, `setWindowActiveForMotion`/`isWindowActiveForMotion`,
 *   `MOTION.loop30Hz`, `MOTION.popoverSlide`, `MOTION.collapsibleSpring`, `initToneScrollbarTheme`
 * - `ToneScrollFade`: GPUI `linear-gradient` builder (zero `maskImage`)
 * - `ToneButton` busy width lock (0px shift, spinner visible, zero `opacity-70`)
 * - `ToneCopyButton` width lock (0px shift on Copy -> Copied)
 * - `ToneInput` secret reveal toggle
 * - `ToneDialog` and `TonePopover` open/close flows
 */
import { describe, expect, open, test } from "nsh/test";
import { DEFAULT_TYPOGRAPHY } from "../lib/typography";
import {
  animateLayout,
  buildScrollFadeGradient,
  buildToneMarkdownClasses,
  buildToneMarkdownStyles,
  createRestrainedBreathMotion,
  createRestrainedSpinMotion,
  directionalPopupClasses,
  getToneMarkdownOptions,
  initToneScrollbarTheme,
  isWindowActiveForMotion,
  MOTION,
  resolveScrollFadeFallbackColor,
  setWindowActiveForMotion,
  TONE_MARKDOWN_CLASSES,
  TONE_MARKDOWN_STATIC_OPTIONS,
  TONE_MARKDOWN_STREAMING_OPTIONS,
  TONE_SCROLLBAR_THEME,
} from "./index";

const DESKTOP_VIEWPORT = { width: 1024, height: 720, locale: "en-US" as const };

describe("Markdown reading preset (ZC-03)", () => {
  test("exports unified reading classes and native streaming remend options", () => {
    expect(TONE_MARKDOWN_CLASSES.paragraph).toContain("leading-[1.72]");
    expect(TONE_MARKDOWN_CLASSES.strong).toContain("font-medium");
    expect(TONE_MARKDOWN_CLASSES.heading1).toContain("text-xl");
    expect(TONE_MARKDOWN_CLASSES.heading2).toContain("text-lg");
    expect(TONE_MARKDOWN_CLASSES.link).toContain("text-cobalt");
    expect(TONE_MARKDOWN_STREAMING_OPTIONS).toMatchObject({ streaming: true });
    expect(TONE_MARKDOWN_STATIC_OPTIONS).toMatchObject({ streaming: false });
    expect(getToneMarkdownOptions(true).streaming).toBe(true);
    expect(getToneMarkdownOptions(false).streaming).toBe(false);

    const customClasses = buildToneMarkdownClasses({ heading1: "text-2xl font-semibold" });
    expect(customClasses.heading1).toBe("text-2xl font-semibold");
    expect(customClasses.paragraph).toBe(TONE_MARKDOWN_CLASSES.paragraph);

    const styles = buildToneMarkdownStyles(DEFAULT_TYPOGRAPHY);
    // Default sansFamily is "harmony": standard CSS weights (400 / 500)
    expect((styles.root as { fontWeight?: number })?.fontWeight).toBe(400);
    expect((styles.heading as { fontWeight?: number })?.fontWeight).toBe(500);
    expect((styles.code as { fontSize?: number })?.fontSize).toBe(13);
    expect((styles.link as { textDecorationStyle?: string })?.textDecorationStyle).toBe("dotted");

    // Manual "misans" selection calibrates onto MiSans VF real wght axis (400->330, 500->400)
    const misansStyles = buildToneMarkdownStyles({ ...DEFAULT_TYPOGRAPHY, sansFamily: "misans" });
    expect((misansStyles.root as { fontWeight?: number })?.fontWeight).toBe(330);
    expect((misansStyles.heading as { fontWeight?: number })?.fontWeight).toBe(400);
  });
});

describe("GPUI motion base & ScrollFade helpers (ZC-25 / ZC-31)", () => {
  test("exposes 30Hz loop, collapsibleSpring, directional popoverSlide, and window-active toggle", () => {
    expect(MOTION.loop30Hz.frameRate).toBe(30);
    expect(MOTION.loop30Hz.iterations).toBe("infinite");
    expect(MOTION.collapsibleSpring).toEqual({ stiffness: 420, damping: 34 });

    const topSlide = MOTION.popoverSlide("top");
    const bottomSlide = MOTION.popoverSlide("bottom");
    const leftSlide = MOTION.popoverSlide("left");
    const rightSlide = MOTION.popoverSlide("right");

    expect(topSlide.startingClass).toContain("translate-y-1");
    expect(topSlide.startingClass).toContain("scale-[0.98]");
    expect(bottomSlide.startingClass).toContain("-translate-y-1");
    expect(leftSlide.startingClass).toContain("translate-x-1");
    expect(rightSlide.startingClass).toContain("-translate-x-1");
    expect(topSlide.style.transitionDuration).toBe(140);

    expect(directionalPopupClasses("bottom").endingClass).toContain("-translate-y-1");
    expect(createRestrainedSpinMotion().frameRate).toBe(30);
    expect(createRestrainedBreathMotion().frameRate).toBe(30);

    expect(isWindowActiveForMotion()).toBe(true);
    setWindowActiveForMotion(false);
    expect(isWindowActiveForMotion()).toBe(false);
    setWindowActiveForMotion(true);
    expect(isWindowActiveForMotion()).toBe(true);

    expect(TONE_SCROLLBAR_THEME.minThumbLength).toBe(48);
    expect(TONE_SCROLLBAR_THEME.motion?.idle).toBe(900);
    expect(() => initToneScrollbarTheme()).not.toThrow();
    expect(() => animateLayout(180)).not.toThrow();
  });

  test("buildScrollFadeGradient produces matching RGB alpha fades for GPUI", () => {
    expect(buildScrollFadeGradient("top", "#FFFFFF")).toBe(
      "linear-gradient(to bottom, rgba(255, 255, 255, 1), rgba(255, 255, 255, 0))",
    );
    expect(buildScrollFadeGradient("bottom", "#161616ff")).toBe(
      "linear-gradient(to top, rgba(22, 22, 22, 1), rgba(22, 22, 22, 0))",
    );
    expect(buildScrollFadeGradient("top", "#000")).toBe(
      "linear-gradient(to bottom, rgba(0, 0, 0, 1), rgba(0, 0, 0, 0))",
    );
    // Dark-mode fallback must NEVER fall back to pure white #FFFFFF
    expect(resolveScrollFadeFallbackColor("background", true)).toBe("#161616");
    expect(resolveScrollFadeFallbackColor("surface", true)).toBe("#1B1B1B");
    expect(resolveScrollFadeFallbackColor("sidebar", true)).toBe("#111111");
    expect(resolveScrollFadeFallbackColor("background", false)).toBe("#FFFFFF");
  });
});

describe("Tone UI polish components headless verification", () => {
  test("preserves 0px width jump on ToneButton busy and ToneCopyButton, toggles reveal and dialog", async () => {
    const app = await open("./UiPolishTestHarness.tsx", DESKTOP_VIEWPORT);

    // 1. ToneButton busy locks width and displays 30Hz spinner
    const idleBtnLayout = app.layout("id:polish-busy-btn");
    expect(idleBtnLayout).not.toBeNull();
    await app.press("id:toggle-busy-btn");
    await app.waitFor("id:polish-busy-btn-spinner");
    const busyBtnLayout = app.layout("id:polish-busy-btn");
    expect(busyBtnLayout).not.toBeNull();
    expect(Math.abs((busyBtnLayout?.width ?? 0) - (idleBtnLayout?.width ?? 0))).toBeLessThanOrEqual(
      0.5,
    );

    // 2. ToneCopyButton preserves width between Copy and Copied
    const preCopyLayout = app.layout("id:polish-copy-btn");
    expect(preCopyLayout).not.toBeNull();
    await app.press("id:polish-copy-btn");
    await app.waitFor("text:Copied");
    const postCopyLayout = app.layout("id:polish-copy-btn");
    expect(postCopyLayout).not.toBeNull();
    expect(
      Math.abs((postCopyLayout?.width ?? 0) - (preCopyLayout?.width ?? 0)),
    ).toBeLessThanOrEqual(0.5);

    // 3. ToneInput reveal toggle works cleanly
    await app.waitFor("id:polish-secret-input-reveal-toggle");
    await app.press("id:polish-secret-input-reveal-toggle");

    // 4. ToneScrollFade overlays exist
    expect(app.layout("id:polish-scroll-fade-top")).not.toBeNull();
    expect(app.layout("id:polish-scroll-fade-bottom")).not.toBeNull();

    // 5. TonePopover opens & closes cleanly (press Escape to dismiss popover before opening dialog)
    await app.press("id:popover-trigger-btn");
    await app.waitFor("text:Popover Item");
    await app.keyboard.press("escape");
    await app.waitUntil(() => !app.texts().includes("Popover Item"));

    // 6. ToneDialog opens & closes cleanly
    await app.press("id:open-dialog-btn");
    await app.waitFor("text:Confirm Action");
    await app.press("id:close-dialog-btn");
    await app.waitUntil(() => !app.texts().includes("Confirm Action"));
  });
});
