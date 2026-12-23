import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer, type ViteDevServer } from "vite";

import type * as ApiKeyListModule from "../components/tone/api-key-list.tsx";
import type * as BottomTabBarModule from "../components/tone/bottom-tab-bar.tsx";
import type * as BreakdownBarModule from "../components/tone/breakdown-bar.tsx";
import type * as MobileHeaderModule from "../components/tone/mobile-header.tsx";
import type * as PageHeaderModule from "../components/tone/page-header.tsx";
import type * as SettingsSectionModule from "../components/tone/settings-section.tsx";
import type * as ShortcutSheetModule from "../components/tone/shortcut-sheet.tsx";
import type * as SplitPaneModule from "../components/tone/split-pane.tsx";
import type * as AlertModule from "../components/ui/alert.tsx";
import type * as AnimatedListModule from "../components/ui/animated-list.tsx";
import type * as AudioPlayerModule from "../components/ui/audio-player.tsx";
import type * as BadgeModule from "../components/ui/badge.tsx";
import type * as ButtonModule from "../components/ui/button.tsx";
import type * as CalloutModule from "../components/ui/callout.tsx";
import type * as CardModule from "../components/ui/card.tsx";
import type * as CheckboxModule from "../components/ui/checkbox.tsx";
import type * as EmptyStateModule from "../components/ui/empty-state.tsx";
import type * as FileTypeIconModule from "../components/ui/file-type-icon.tsx";
import type * as HoverHighlightModule from "../components/ui/hover-highlight.tsx";
import type * as InputModule from "../components/ui/input.tsx";
import type * as KbdModule from "../components/ui/kbd.tsx";
import type * as KpiCardModule from "../components/ui/kpi-card.tsx";
import type * as ListCellModule from "../components/ui/list-cell.tsx";
import type * as MeterModule from "../components/ui/meter.tsx";
import type * as PageTransitionModule from "../components/ui/page-transition.tsx";
import type * as ProgressModule from "../components/ui/progress.tsx";
import type * as ProgressRingModule from "../components/ui/progress-ring.tsx";
import type * as RadioGroupModule from "../components/ui/radio-group.tsx";
import type * as RollingNumberModule from "../components/ui/rolling-number.tsx";
import type * as SelectModule from "../components/ui/select.tsx";
import type * as StatefulButtonModule from "../components/ui/stateful-button.tsx";
import type * as SwitchModule from "../components/ui/switch.tsx";
import type * as TextareaModule from "../components/ui/textarea.tsx";
import type * as TransitionPanelModule from "../components/ui/transition-panel.tsx";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = path.resolve(__dirname, "../..");
const SRC_DIR = path.join(WEB_ROOT, "src");

const AI_EXCLUSIVE_UI = new Set([
  "approval-card.tsx",
  "chat-message.tsx",
  "model-switcher.tsx",
  "prompt-composer.tsx",
  "thinking-shimmer.tsx",
  "tool-trace.tsx",
  "citation-chip.tsx",
  "ai-stream.ts",
  "ai-stream.tsx",
]);

const NON_AI_TONE_FILES = [
  "api-key-list.tsx",
  "bottom-tab-bar.tsx",
  "breakdown-bar.tsx",
  "mobile-header.tsx",
  "page-header.tsx",
  "settings-section.tsx",
  "shortcut-sheet.tsx",
  "split-pane.tsx",
] as const;

function hexToRgb(hex: string): [number, number, number] {
  const clean = hex.replace("#", "");
  const expanded =
    clean.length === 3
      ? clean
          .split("")
          .map((c) => c + c)
          .join("")
      : clean;
  return [
    Number.parseInt(expanded.slice(0, 2), 16),
    Number.parseInt(expanded.slice(2, 4), 16),
    Number.parseInt(expanded.slice(4, 6), 16),
  ];
}

function relativeLuminance(hex: string): number {
  const [r, g, b] = hexToRgb(hex).map((v) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrastRatio(fgHex: string, bgHex: string): number {
  const l1 = relativeLuminance(fgHex);
  const l2 = relativeLuminance(bgHex);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

function extractCssHexVars(block: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const match of block.matchAll(/(--[a-z0-9-]+)\s*:\s*(#[0-9a-fA-F]{3,6})\s*;/g)) {
    out[match[1]] = match[2];
  }
  return out;
}

describe("Tone UI v1.3 foundation tokens, styles, and WCAG AA contrast", () => {
  const tokensCss = fs.readFileSync(path.join(SRC_DIR, "styles/tone-tokens.css"), "utf8");
  const tailwindCss = fs.readFileSync(path.join(SRC_DIR, "styles/tone-tailwind.css"), "utf8");
  const fontsCss = fs.readFileSync(path.join(SRC_DIR, "styles/tone-fonts.css"), "utf8");
  const overrideCss = fs.readFileSync(path.join(SRC_DIR, "styles/tone-theme-override.css"), "utf8");
  const indexCss = fs.readFileSync(path.join(SRC_DIR, "index.css"), "utf8");

  it("defines Light and Dark surface ladders, 90/9/1 palette, weights 400/500/600, radii, glass, focus, motion <= 250ms, and tabular-nums", () => {
    const requiredTokens = [
      /--tone-bg:\s*#ffffff;/,
      /--tone-bg:\s*#0a0a0b;/,
      /--tone-bg-surface:\s*#ffffff;/,
      /--tone-bg-surface:\s*#171719;/,
      /--tone-bg-card:/,
      /--tone-bg-sidebar:/,
      /--tone-bg-recessed:/,
      /--tone-bg-subtle:/,
      /--tone-bg-elevated:/,
      /--tone-bg-popover:/,
      /--tone-bg-input:/,
      /--tone-text-xs:\s*max\([^;]+,\s*12px\);/,
      /--tone-weight-regular:\s*400;/,
      /--tone-weight-medium:\s*500;/,
      /--tone-weight-semibold:\s*600;/,
      /--tone-radius-sm:\s*6px;/,
      /--tone-radius-md:\s*10px;/,
      /--tone-radius-lg:\s*16px;/,
      /--tone-radius-xl:\s*22px;/,
      /--tone-corner-shape:\s*superellipse\(1\.75\);/,
      /--tone-dur-instant:\s*75ms;/,
      /--tone-dur-micro:\s*110ms;/,
      /--tone-dur-control:\s*160ms;/,
      /--tone-dur-surface:\s*220ms;/,
      /--tone-ease-out:/,
      /--tone-ease-exit:/,
      /--tone-ease-spring:\s*linear\(/,
      /\.tone-focus:focus-visible/,
      /\.tone-tabular\b[\s\S]*?font-variant-numeric:\s*tabular-nums/,
      /\.tone-glass-bar\b/,
      /\.tone-glass-floating\b/,
      /\.tone-glass-pill-active\b/,
      /\.tone-touch-target\b/,
      /\.tone-hover-reveal\b/,
      /\.tone-rtl-flip\b/,
      /@media\s*\(prefers-reduced-motion:\s*reduce\)/,
      /@media\s*\(prefers-contrast:\s*more\)/,
      /@media\s*\(forced-colors:\s*active\)/,
      /@media\s+print\b/,
    ];

    for (const pattern of requiredTokens) {
      assert.match(tokensCss, pattern, `Expected tone-tokens.css to match ${pattern}`);
    }
  });

  it("supports all 4 dark mode selectors consistently across stylesheets and aligns tone-tailwind.css with SSOT", () => {
    for (const [name, content] of [
      ["tone-tokens.css", tokensCss],
      ["tone-tailwind.css", tailwindCss],
      ["tone-theme-override.css", overrideCss],
      ["index.css", indexCss],
    ] as const) {
      assert.match(content, /\.dark\b/, `${name} must support .dark`);
      assert.match(content, /\[data-theme="dark"\]/, `${name} must support [data-theme="dark"]`);
      assert.match(
        content,
        /\[data-tone-mode="dark"\]/,
        `${name} must support [data-tone-mode="dark"]`,
      );
    }

    assert.match(tailwindCss, /@custom-variant dark\b/);
    assert.match(tailwindCss, /@theme inline\b/);
    assert.equal(/--ease-tone-out:/.test(tailwindCss), false);
    assert.equal(/--ease-tone-exit:/.test(tailwindCss), false);
    assert.equal(/--ease-tone-drawer:/.test(tailwindCss), false);
    assert.match(fontsCss, /@luzixu\/mi-sans\/wght\.css/);
    assert.match(indexCss, /font-size:\s*max\(16px,\s*1em\);/);
    assert.match(indexCss, /\[data-slot="card"\]\s+\[data-slot="card"\]/);
  });

  it("ensures every custom syntax & file-accent token in index.css passes WCAG AA (>= 4.5:1) in Light and Dark modes", () => {
    const rootBlock = indexCss.match(/:root\s*\{([\s\S]*?)\}/)?.[1] ?? "";
    const darkBlock = indexCss.match(/\.dark,[\s\S]*?\{([\s\S]*?)\}/)?.[1] ?? "";
    const lightVars = extractCssHexVars(rootBlock);
    const darkVars = extractCssHexVars(darkBlock);

    assert.ok(Object.keys(lightVars).length >= 10, "Expected light custom tokens in index.css");
    assert.ok(Object.keys(darkVars).length >= 10, "Expected dark custom tokens in index.css");

    for (const [token, hex] of Object.entries(lightVars)) {
      const onSubtle = contrastRatio(hex, "#fafafa");
      assert.ok(
        onSubtle >= 4.5,
        `Light token ${token} (${hex}) contrast on #fafafa is ${onSubtle.toFixed(2)} (< 4.5 AA)`,
      );
    }

    for (const [token, hex] of Object.entries(darkVars)) {
      const onCard = contrastRatio(hex, "#171719");
      assert.ok(
        onCard >= 4.5,
        `Dark token ${token} (${hex}) contrast on #171719 is ${onCard.toFixed(2)} (< 4.5 AA)`,
      );
    }
  });

  it("defines GPU-composited motion craft utilities in index.css with zero catch-all transition utility and prefers-reduced-motion fallback", () => {
    const forbiddenTransition = ["transition", "all"].join("-");
    assert.equal(new RegExp(`\\b${forbiddenTransition}\\b`).test(indexCss), false);

    const requiredUtilities = [
      /\.tone-pressable\s*\{[\s\S]*?--tone-press-scale:\s*0\.985;/,
      /\.tone-pressable:active:not\(:disabled\):not\(\[aria-disabled="true"\]\):not\(\[data-disabled="true"\]\)/,
      /\.tone-card-interactive\s*\{[\s\S]*?transition-property:\s*transform,\s*border-color,\s*background-color;/,
      /\.tone-svg-draw\s*\{[\s\S]*?stroke-dasharray:/,
      /\.tone-pulse-calm\s*\{[\s\S]*?animation:\s*tone-pulse-calm\b/,
      /\.tone-wave-bar\s*\{[\s\S]*?transform-box:\s*fill-box;/,
      /\.tone-view-enter\s*\{[\s\S]*?animation:\s*tone-view-enter-in\s+200ms\b/,
      /@keyframes\s+tone-view-enter-in\s*\{[\s\S]*?translate3d\(0,\s*4px,\s*0\)/,
      /@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{[\s\S]*?\.tone-svg-draw,[\s\S]*?\.tone-pulse-calm,[\s\S]*?\.tone-wave-bar,[\s\S]*?\.tone-view-enter[\s\S]*?animation:\s*none;/,
      /\[data-tone-motion="instant"\][\s\S]*?\.tone-pressable[\s\S]*?\.tone-view-enter/,
    ];

    for (const pattern of requiredUtilities) {
      assert.match(indexCss, pattern, `Expected index.css to match ${pattern}`);
    }
  });
});

describe("Tone UI v1.3 static audit across all non-AI ui/* and tone/* primitives", () => {
  const uiDir = path.join(SRC_DIR, "components/ui");
  const toneDir = path.join(SRC_DIR, "components/tone");
  const ownedFiles = [
    ...fs
      .readdirSync(uiDir, { withFileTypes: true })
      .filter(
        (entry) =>
          entry.isFile() &&
          !AI_EXCLUSIVE_UI.has(entry.name) &&
          (entry.name.endsWith(".tsx") || entry.name.endsWith(".ts")),
      )
      .map((entry) => path.join(uiDir, entry.name)),
    ...NON_AI_TONE_FILES.map((f) => path.join(toneDir, f)),
  ];

  it("enforces zero @radix-ui, zero asChild, zero catch-all transition utility, zero alert/confirm, and valid 400/500/600 weights", () => {
    assert.ok(
      ownedFiles.length >= 90,
      `Expected >= 90 owned primitive files, got ${ownedFiles.length}`,
    );
    const forbiddenTransition = ["transition", "all"].join("-");
    const forbiddenTransitionRe = new RegExp(`\\b${forbiddenTransition}\\b`);
    const violations: string[] = [];

    for (const file of ownedFiles) {
      const rel = path.relative(WEB_ROOT, file);
      const src = fs.readFileSync(file, "utf8");
      if (/@radix-ui|\basChild\b/.test(src)) {
        violations.push(`${rel}: forbidden @radix-ui or asChild`);
      }
      if (forbiddenTransitionRe.test(src)) {
        violations.push(`${rel}: forbidden ${forbiddenTransition}`);
      }
      if (/\b(window\.)?(alert|confirm|prompt)\s*\(/.test(src)) {
        violations.push(`${rel}: forbidden native alert/confirm/prompt`);
      }
      if (/\bfont-(thin|extralight|light|bold|extrabold|black)\b/.test(src)) {
        violations.push(`${rel}: forbidden Tailwind font weight outside 400/500/600`);
      }
      if (/fontWeight\s*[:=]\s*["']?(?:100|200|300|700|800|900|bold|light)\b/.test(src)) {
        violations.push(`${rel}: forbidden SVG/style fontWeight outside 400/500/600`);
      }
    }

    assert.deepEqual(violations, []);
  });

  it("ensures every non-AI components/tone/* primitive supports zh-tw alongside zh", () => {
    const violations: string[] = [];
    for (const name of NON_AI_TONE_FILES) {
      const src = fs.readFileSync(path.join(toneDir, name), "utf8");
      if (/===\s*"zh"(?!\s*\|\|)/.test(src)) {
        violations.push(`components/tone/${name}: missing zh-tw locale parity`);
      }
    }
    assert.deepEqual(violations, []);
  });
});

describe("Tone UI v1.3 primitives SSR rendering, Base UI polymorphism, dark mode, keyboard & a11y", () => {
  let server: ViteDevServer;
  let buttonMod: typeof ButtonModule;
  let cardMod: typeof CardModule;
  let inputMod: typeof InputModule;
  let textareaMod: typeof TextareaModule;
  let selectMod: typeof SelectModule;
  let switchMod: typeof SwitchModule;
  let checkboxMod: typeof CheckboxModule;
  let radioGroupMod: typeof RadioGroupModule;
  let badgeMod: typeof BadgeModule;
  let alertMod: typeof AlertModule;
  let calloutMod: typeof CalloutModule;
  let kbdMod: typeof KbdModule;
  let kpiCardMod: typeof KpiCardModule;
  let progressMod: typeof ProgressModule;
  let meterMod: typeof MeterModule;
  let listCellMod: typeof ListCellModule;
  let fileTypeIconMod: typeof FileTypeIconModule;
  let audioPlayerMod: typeof AudioPlayerModule;
  let pageHeaderMod: typeof PageHeaderModule;
  let mobileHeaderMod: typeof MobileHeaderModule;
  let bottomTabBarMod: typeof BottomTabBarModule;
  let breakdownBarMod: typeof BreakdownBarModule;
  let settingsSectionMod: typeof SettingsSectionModule;
  let apiKeyListMod: typeof ApiKeyListModule;
  let splitPaneMod: typeof SplitPaneModule;
  let shortcutSheetMod: typeof ShortcutSheetModule;
  let emptyStateMod: typeof EmptyStateModule;
  let pageTransitionMod: typeof PageTransitionModule;
  let transitionPanelMod: typeof TransitionPanelModule;
  let animatedListMod: typeof AnimatedListModule;
  let hoverHighlightMod: typeof HoverHighlightModule;
  let statefulButtonMod: typeof StatefulButtonModule;
  let rollingNumberMod: typeof RollingNumberModule;
  let progressRingMod: typeof ProgressRingModule;

  before(async () => {
    server = await createServer({
      root: WEB_ROOT,
      appType: "custom",
      logLevel: "silent",
      server: { middlewareMode: true, ws: false, watch: null },
      optimizeDeps: { noDiscovery: true },
    });

    [
      buttonMod,
      cardMod,
      inputMod,
      textareaMod,
      selectMod,
      switchMod,
      checkboxMod,
      radioGroupMod,
      badgeMod,
      alertMod,
      calloutMod,
      kbdMod,
      kpiCardMod,
      progressMod,
      meterMod,
      listCellMod,
      fileTypeIconMod,
      audioPlayerMod,
      pageHeaderMod,
      mobileHeaderMod,
      bottomTabBarMod,
      breakdownBarMod,
      settingsSectionMod,
      apiKeyListMod,
      splitPaneMod,
      shortcutSheetMod,
      emptyStateMod,
      pageTransitionMod,
      transitionPanelMod,
      animatedListMod,
      hoverHighlightMod,
      statefulButtonMod,
      rollingNumberMod,
      progressRingMod,
    ] = (await Promise.all([
      server.ssrLoadModule("/src/components/ui/button.tsx"),
      server.ssrLoadModule("/src/components/ui/card.tsx"),
      server.ssrLoadModule("/src/components/ui/input.tsx"),
      server.ssrLoadModule("/src/components/ui/textarea.tsx"),
      server.ssrLoadModule("/src/components/ui/select.tsx"),
      server.ssrLoadModule("/src/components/ui/switch.tsx"),
      server.ssrLoadModule("/src/components/ui/checkbox.tsx"),
      server.ssrLoadModule("/src/components/ui/radio-group.tsx"),
      server.ssrLoadModule("/src/components/ui/badge.tsx"),
      server.ssrLoadModule("/src/components/ui/alert.tsx"),
      server.ssrLoadModule("/src/components/ui/callout.tsx"),
      server.ssrLoadModule("/src/components/ui/kbd.tsx"),
      server.ssrLoadModule("/src/components/ui/kpi-card.tsx"),
      server.ssrLoadModule("/src/components/ui/progress.tsx"),
      server.ssrLoadModule("/src/components/ui/meter.tsx"),
      server.ssrLoadModule("/src/components/ui/list-cell.tsx"),
      server.ssrLoadModule("/src/components/ui/file-type-icon.tsx"),
      server.ssrLoadModule("/src/components/ui/audio-player.tsx"),
      server.ssrLoadModule("/src/components/tone/page-header.tsx"),
      server.ssrLoadModule("/src/components/tone/mobile-header.tsx"),
      server.ssrLoadModule("/src/components/tone/bottom-tab-bar.tsx"),
      server.ssrLoadModule("/src/components/tone/breakdown-bar.tsx"),
      server.ssrLoadModule("/src/components/tone/settings-section.tsx"),
      server.ssrLoadModule("/src/components/tone/api-key-list.tsx"),
      server.ssrLoadModule("/src/components/tone/split-pane.tsx"),
      server.ssrLoadModule("/src/components/tone/shortcut-sheet.tsx"),
      server.ssrLoadModule("/src/components/ui/empty-state.tsx"),
      server.ssrLoadModule("/src/components/ui/page-transition.tsx"),
      server.ssrLoadModule("/src/components/ui/transition-panel.tsx"),
      server.ssrLoadModule("/src/components/ui/animated-list.tsx"),
      server.ssrLoadModule("/src/components/ui/hover-highlight.tsx"),
      server.ssrLoadModule("/src/components/ui/stateful-button.tsx"),
      server.ssrLoadModule("/src/components/ui/rolling-number.tsx"),
      server.ssrLoadModule("/src/components/ui/progress-ring.tsx"),
    ])) as [
      typeof ButtonModule,
      typeof CardModule,
      typeof InputModule,
      typeof TextareaModule,
      typeof SelectModule,
      typeof SwitchModule,
      typeof CheckboxModule,
      typeof RadioGroupModule,
      typeof BadgeModule,
      typeof AlertModule,
      typeof CalloutModule,
      typeof KbdModule,
      typeof KpiCardModule,
      typeof ProgressModule,
      typeof MeterModule,
      typeof ListCellModule,
      typeof FileTypeIconModule,
      typeof AudioPlayerModule,
      typeof PageHeaderModule,
      typeof MobileHeaderModule,
      typeof BottomTabBarModule,
      typeof BreakdownBarModule,
      typeof SettingsSectionModule,
      typeof ApiKeyListModule,
      typeof SplitPaneModule,
      typeof ShortcutSheetModule,
      typeof EmptyStateModule,
      typeof PageTransitionModule,
      typeof TransitionPanelModule,
      typeof AnimatedListModule,
      typeof HoverHighlightModule,
      typeof StatefulButtonModule,
      typeof RollingNumberModule,
      typeof ProgressRingModule,
    ];
  });

  after(async () => {
    await server?.close();
  });

  it("renders ToneButton with focus ring, 44px touch target, loading width-lock, and Base UI render polymorphism", () => {
    const primaryHtml = renderToStaticMarkup(
      React.createElement(buttonMod.ToneButton, { variant: "primary" }, "Save changes"),
    );
    assert.match(primaryHtml, /<button\b/);
    assert.match(primaryHtml, /tone-focus/);
    assert.match(primaryHtml, /tone-touch-target/);
    assert.match(primaryHtml, /data-variant="primary"/);

    const loadingHtml = renderToStaticMarkup(
      React.createElement(buttonMod.ToneButton, { loading: true }, "Saving"),
    );
    assert.match(loadingHtml, /aria-busy="true"/);
    assert.match(loadingHtml, /data-loading="true"/);
    assert.match(loadingHtml, /\binvisible\b/);

    const linkHtml = renderToStaticMarkup(
      React.createElement(
        buttonMod.ToneButton,
        {
          variant: "secondary",
          render: React.createElement("a", { href: "/docs/tone" }),
        },
        "Read guide",
      ),
    );
    assert.match(linkHtml, /<a\b[^>]*href="\/docs\/tone"/);
    assert.equal(/<button\b/.test(linkHtml), false);
  });

  it("renders ToneInput, ToneTextarea, ToneSelect, ToneSwitch, ToneCheckbox, and ToneRadioGroup with mobile 16px floor and WAI-ARIA bindings", () => {
    const inputHtml = renderToStaticMarkup(
      React.createElement(inputMod.ToneInput, {
        "aria-label": "API endpoint",
        error: "Invalid URL",
        togglePassword: true,
        defaultValue: "https://example.com",
      }),
    );
    assert.match(inputHtml, /max\(16px,/);
    assert.match(inputHtml, /aria-invalid="true"/);
    assert.match(inputHtml, /aria-describedby="/);
    assert.match(inputHtml, /role="alert"/);
    assert.match(inputHtml, /Invalid URL/);

    const textareaHtml = renderToStaticMarkup(
      React.createElement(textareaMod.ToneTextarea, {
        "aria-label": "Summary",
        error: "Required",
      }),
    );
    assert.match(textareaHtml, /max\(16px,/);
    assert.match(textareaHtml, /aria-invalid="true"/);

    const selectHtml = renderToStaticMarkup(
      React.createElement(selectMod.ToneSelect, {
        ariaLabel: "Region",
        value: "ap",
        options: [
          { value: "ap", label: "Asia Pacific" },
          { value: "eu", label: "Europe" },
        ],
      }),
    );
    assert.match(selectHtml, /tone-touch-target/);
    assert.match(selectHtml, /max\(16px,/);
    assert.match(selectHtml, /Asia Pacific/);

    const switchHtml = renderToStaticMarkup(
      React.createElement(switchMod.ToneSwitch, {
        checked: true,
        label: "Auto-index",
      }),
    );
    assert.match(switchHtml, /role="switch"/);
    assert.match(switchHtml, /aria-checked="true"/);

    const checkboxHtml = renderToStaticMarkup(
      React.createElement(checkboxMod.ToneCheckbox, {
        checked: "indeterminate",
        label: "Select all",
      }),
    );
    assert.match(checkboxHtml, /role="checkbox"/);
    assert.match(checkboxHtml, /aria-checked="mixed"/);

    const radioHtml = renderToStaticMarkup(
      React.createElement(radioGroupMod.ToneRadioGroup, {
        value: "balanced",
        label: "Routing policy",
        options: [
          { value: "balanced", label: "Balanced" },
          { value: "local", label: "Local only" },
        ],
      }),
    );
    assert.match(radioHtml, /role="radiogroup"/);
    assert.match(radioHtml, /role="radio"/);
  });

  it("renders data-slot surfaces, tabular numerals, dark-mode wrapper, and compliant SVG FileTypeIcon weights", () => {
    const darkTreeHtml = renderToStaticMarkup(
      React.createElement(
        "div",
        { className: "tone-app dark", "data-theme": "dark", "data-tone-mode": "dark" },
        React.createElement(
          cardMod.ToneCard,
          null,
          React.createElement(
            cardMod.ToneCardHeader,
            null,
            React.createElement(cardMod.ToneCardTitle, null, "Workspace Health"),
          ),
          React.createElement(
            cardMod.ToneCardContent,
            null,
            React.createElement(kpiCardMod.ToneKpiCard, {
              label: "Throughput",
              value: 1280,
              suffix: " req/s",
              delta: "+12%",
              deltaTone: "success",
            }),
            React.createElement(progressMod.ToneProgress, {
              value: 68,
              label: "Index progress",
              showValue: true,
            }),
            React.createElement(meterMod.ToneMeter, {
              value: 74,
              max: 100,
              tone: "usage",
              label: "Storage",
              showValue: true,
            }),
            React.createElement(badgeMod.ToneBadge, { tone: "success" }, "Healthy"),
            React.createElement(
              alertMod.ToneAlert,
              { tone: "info", title: "Ready" },
              "All services operational",
            ),
            React.createElement(
              calloutMod.ToneCallout,
              { tone: "warning", title: "Quota" },
              "Approaching monthly limit",
            ),
            React.createElement(kbdMod.ToneKbd, null, "⌘K"),
            React.createElement(
              listCellMod.ToneListGroup,
              { title: "Settings" },
              React.createElement(listCellMod.ToneListCell, {
                title: "Notifications",
                value: "Enabled",
              }),
            ),
            React.createElement(fileTypeIconMod.FileTypeIcon, {
              fileName: "deck.pptx",
              size: "lg",
              label: "Presentation",
            }),
          ),
        ),
      ),
    );

    assert.match(darkTreeHtml, /class="tone-app dark"/);
    assert.match(darkTreeHtml, /data-theme="dark"/);
    assert.match(darkTreeHtml, /data-slot="card"/);
    assert.match(darkTreeHtml, /data-slot="kpi-card"/);
    assert.match(darkTreeHtml, /tone-tabular/);
    assert.match(darkTreeHtml, /data-slot="progress"/);
    assert.match(darkTreeHtml, /data-slot="meter"/);
    assert.match(darkTreeHtml, /data-slot="badge"/);
    assert.match(darkTreeHtml, /data-slot="alert"/);
    assert.match(darkTreeHtml, /data-slot="callout"/);
    assert.match(darkTreeHtml, /data-slot="kbd"/);
    assert.match(darkTreeHtml, /data-slot="list-group"/);
    assert.match(darkTreeHtml, /data-slot="list-cell"/);
    assert.match(darkTreeHtml, /data-slot="file-type-icon"/);
    assert.match(darkTreeHtml, /font-weight="600"/);
    assert.equal(/font-weight="700"/.test(darkTreeHtml), false);
  });

  it("renders ToneAudioPlayer with WAI-ARIA slider semantics and tabular timestamps", () => {
    assert.equal(audioPlayerMod.formatAudioTime(125), "02:05");
    assert.equal(audioPlayerMod.formatAudioTime(3661), "1:01:01");

    const audioHtml = renderToStaticMarkup(
      React.createElement(audioPlayerMod.ToneAudioPlayer, {
        title: "Weekly sync",
        duration: 180,
        locale: "zh-tw",
      }),
    );
    assert.match(audioHtml, /data-slot="audio-player"/);
    assert.match(audioHtml, /role="slider"/);
    assert.match(audioHtml, /aria-label="音频进度"/);
    assert.match(audioHtml, /aria-valuemax="180"/);
    assert.match(audioHtml, /tone-tabular/);
  });

  it("renders all 8 non-AI components/tone/* with SSOT API parity, RTL/zh-tw support, keyboard roles, and data-slot", () => {
    const pageHeaderHtml = renderToStaticMarkup(
      React.createElement(pageHeaderMod.TonePageHeader, {
        title: "Workspace",
        headingAs: "h2",
        meta: "4 members",
      }),
    );
    assert.match(pageHeaderHtml, /data-slot="tone-page-header"/);
    assert.match(pageHeaderHtml, /<h2\b[^>]*tone-display-heading/);

    const mobileHeaderHtml = renderToStaticMarkup(
      React.createElement(mobileHeaderMod.ToneMobileHeader, {
        title: "Inbox",
        onBack: () => {},
        onTitleClick: () => {},
        locale: "zh-tw",
      }),
    );
    assert.match(mobileHeaderHtml, /data-slot="tone-mobile-header"/);
    assert.match(mobileHeaderHtml, /aria-label="返回"/);
    assert.match(mobileHeaderHtml, /tone-rtl-flip/);
    assert.match(mobileHeaderHtml, /min-w-\[44px\]/);

    const tabBarHtml = renderToStaticMarkup(
      React.createElement(bottomTabBarMod.ToneBottomTabBar, {
        activeId: "hub",
        onChange: () => {},
        locale: "zh-tw",
        items: [
          { id: "hub", label: "Hub", icon: React.createElement("span", null, "•"), badge: 3 },
          {
            id: "spaces",
            label: "Spaces",
            icon: React.createElement("span", null, "•"),
            badge: true,
          },
        ],
      }),
    );
    assert.match(tabBarHtml, /data-slot="tone-bottom-tab-bar"/);
    assert.match(tabBarHtml, /aria-label="主导航"/);
    assert.match(tabBarHtml, /role="tablist"/);
    assert.match(tabBarHtml, /role="tab"[^>]*aria-selected="true"[^>]*tabindex="0"/);
    assert.match(tabBarHtml, /role="tab"[^>]*aria-selected="false"[^>]*tabindex="-1"/);
    assert.match(tabBarHtml, /-end-1/);
    assert.match(tabBarHtml, /-end-2\.5/);
    assert.match(tabBarHtml, /min-h-\[44px\]/);

    const breakdownHtml = renderToStaticMarkup(
      React.createElement(breakdownBarMod.ToneBreakdownBar, {
        segments: [],
        locale: "zh-tw",
      }),
    );
    assert.match(breakdownHtml, /data-slot="tone-breakdown-bar"/);
    assert.match(breakdownHtml, /暂无数据/);

    const SettingsSection = settingsSectionMod.ToneSettingsSection as React.ComponentType<
      Omit<SettingsSectionModule.ToneSettingsSectionProps, "children">
    >;
    const settingsHtml = renderToStaticMarkup(
      React.createElement(
        SettingsSection,
        {
          title: "Security",
          action: React.createElement("span", null, "Manage"),
        },
        React.createElement("div", null, "Body"),
      ),
    );
    assert.match(settingsHtml, /data-slot="tone-settings-section"/);
    assert.match(settingsHtml, /data-slot="card"/);

    const apiKeyHtml = renderToStaticMarkup(
      React.createElement(apiKeyListMod.ToneApiKeyList, {
        items: [
          {
            id: "k1",
            name: "CI Runner",
            prefix: "fdb_live_",
            scope: "read",
            status: "active",
          },
        ],
        locale: "zh-tw",
      }),
    );
    assert.match(apiKeyHtml, /data-slot="tone-api-key-list"/);
    assert.match(apiKeyHtml, /data-slot="card"/);
    assert.match(apiKeyHtml, /break-all/);

    const splitPaneHtml = renderToStaticMarkup(
      React.createElement(splitPaneMod.ToneSplitPane, {
        first: React.createElement("div", null, "List"),
        second: React.createElement("div", null, "Detail"),
        locale: "zh-tw",
      }),
    );
    assert.match(splitPaneHtml, /data-slot="tone-split-pane"/);

    assert.deepEqual(shortcutSheetMod.formatToneShortcutTokens("mod+k", true), ["⌘", "K"]);
    assert.deepEqual(shortcutSheetMod.formatToneShortcutTokens("mod+k", false), ["Ctrl", "K"]);
    assert.deepEqual(shortcutSheetMod.formatToneShortcutTokens("g i", true), ["G", "then", "I"]);
  });

  it("renders upgraded ToneEmptyState with custom ReactNode illustration slot, built-in variants, icon fallback, and hidden visual mode", () => {
    const customHtml = renderToStaticMarkup(
      React.createElement(emptyStateMod.ToneEmptyState, {
        illustration: React.createElement(
          "svg",
          { "data-testid": "spaces-vault-art", viewBox: "0 0 96 64" },
          React.createElement("rect", { x: 8, y: 8, width: 80, height: 48 }),
        ),
        title: "No files yet",
        description: "Upload documents to index them",
      }),
    );
    assert.match(customHtml, /data-slot="empty-state"/);
    assert.match(customHtml, /data-slot="empty-state-illustration"/);
    assert.match(customHtml, /tone-view-enter/);
    assert.match(customHtml, /data-testid="spaces-vault-art"/);

    const builtInHtml = renderToStaticMarkup(
      React.createElement(emptyStateMod.ToneEmptyState, {
        illustration: "search",
        title: "No matches",
      }),
    );
    assert.match(builtInHtml, /data-slot="empty-state-illustration"/);
    assert.match(builtInHtml, /<svg\b/);

    const iconHtml = renderToStaticMarkup(
      React.createElement(emptyStateMod.ToneEmptyState, {
        icon: React.createElement("span", { "data-testid": "legacy-icon" }, "★"),
        title: "Legacy icon",
      }),
    );
    assert.match(iconHtml, /data-slot="empty-state-icon"/);
    assert.match(iconHtml, /data-testid="legacy-icon"/);

    const hiddenHtml = renderToStaticMarkup(
      React.createElement(emptyStateMod.ToneEmptyState, {
        illustration: false,
        title: "Minimal empty",
      }),
    );
    assert.equal(/data-slot="empty-state-illustration"/.test(hiddenHtml), false);
    assert.equal(/data-slot="empty-state-icon"/.test(hiddenHtml), false);
  });

  it("validates TonePageTransition, ToneTransitionPanel, and ToneAnimatedList spring/stagger bounds", () => {
    assert.equal(pageTransitionMod.resolveToneNavDirection("/spaces", "/spaces/doc-1"), "forward");
    assert.equal(pageTransitionMod.resolveToneNavDirection("/spaces/doc-1", "/spaces"), "back");
    assert.equal(pageTransitionMod.resolveToneNavDirection("/spaces", "/tables"), "sibling");

    const PageTransition = pageTransitionMod.TonePageTransition as React.ComponentType<
      Omit<PageTransitionModule.TonePageTransitionProps, "children">
    >;
    const pageHtml = renderToStaticMarkup(
      React.createElement(
        PageTransition,
        { transitionKey: "hub", kind: "sibling", spring: "fluid" },
        React.createElement("div", null, "Hub body"),
      ),
    );
    assert.match(pageHtml, /data-slot="page-transition"/);
    assert.match(pageHtml, /data-kind="sibling"/);

    const TransitionPanel = transitionPanelMod.ToneTransitionPanel as React.ComponentType<
      Omit<TransitionPanelModule.ToneTransitionPanelProps, "children">
    >;
    const panelHtml = renderToStaticMarkup(
      React.createElement(
        TransitionPanel,
        { activeKey: "overview", direction: 1, spring: "snappy" },
        React.createElement("div", null, "Tab content"),
      ),
    );
    assert.match(panelHtml, /data-slot="transition-panel"/);
    assert.match(panelHtml, /Tab content/);

    assert.equal(animatedListMod.resolveToneStaggerDelay(0), 0);
    assert.equal(animatedListMod.resolveToneStaggerDelay(1), 0.028);
    assert.equal(animatedListMod.resolveToneStaggerDelay(1, 120), 0.036);
    assert.ok(animatedListMod.resolveToneStaggerDelay(40) <= 0.12);
    assert.ok(animatedListMod.resolveToneStaggerDelay(40, 36, 500) <= 0.14);

    const AnimatedList = animatedListMod.ToneAnimatedList as React.ComponentType<
      Omit<AnimatedListModule.ToneAnimatedListProps, "children">
    >;
    const AnimatedItem = animatedListMod.ToneAnimatedItem as unknown as React.ComponentType<
      Omit<AnimatedListModule.ToneAnimatedItemProps, "children"> & { key?: string }
    >;
    const listHtml = renderToStaticMarkup(
      React.createElement(
        AnimatedList,
        { staggerMs: 28, disableLayout: true },
        React.createElement(AnimatedItem, { key: "a", staggerIndex: 0 }, "Row A"),
        React.createElement(AnimatedItem, { key: "b", staggerIndex: 1 }, "Row B"),
      ),
    );
    assert.match(listHtml, /data-slot="animated-list"/);
    assert.match(listHtml, /data-slot="animated-item"/);
    assert.match(listHtml, /Row A/);
    assert.match(listHtml, /Row B/);
  });

  it("renders ToneHoverHighlight, ToneStatefulButton, ToneRollingNumber, and ToneProgressRing with a11y and tabular-nums guarantees", () => {
    const hoverHtml = renderToStaticMarkup(
      React.createElement(hoverHighlightMod.ToneHoverHighlight, {
        activeId: "hub",
        role: "tablist",
        orientation: "vertical",
        showActiveIndicator: true,
        ariaLabel: "Workspace sections",
        items: [
          { id: "hub", label: "Hub", badge: React.createElement("span", null, "3") },
          { id: "spaces", label: "Spaces", disabled: true },
        ],
      }),
    );
    assert.match(hoverHtml, /data-slot="hover-highlight"/);
    assert.match(hoverHtml, /role="tablist"/);
    assert.match(hoverHtml, /role="tab"[^>]*aria-selected="true"/);
    assert.match(hoverHtml, /tone-pressable/);
    assert.match(hoverHtml, /data-disabled="true"/);

    const idleBtnHtml = renderToStaticMarkup(
      React.createElement(statefulButtonMod.ToneStatefulButton, {
        status: "idle",
        idleLabel: "Save",
        idleIcon: React.createElement("span", { "data-testid": "save-icon" }, "•"),
      }),
    );
    assert.match(idleBtnHtml, /data-slot="stateful-button"/);
    assert.match(idleBtnHtml, /aria-live="polite"/);
    assert.match(idleBtnHtml, /aria-atomic="true"/);
    assert.match(idleBtnHtml, /data-testid="save-icon"/);

    const loadingBtnHtml = renderToStaticMarkup(
      React.createElement(statefulButtonMod.ToneStatefulButton, {
        status: "loading",
        idleLabel: "Save",
        loadingLabel: "Saving",
      }),
    );
    assert.match(loadingBtnHtml, /aria-busy="true"/);
    assert.match(loadingBtnHtml, /data-status="loading"/);

    const errorBtnHtml = renderToStaticMarkup(
      React.createElement(statefulButtonMod.ToneStatefulButton, {
        status: "error",
        variant: "primary",
        idleLabel: "Approve",
        errorLabel: "Retry",
      }),
    );
    assert.match(errorBtnHtml, /data-status="error"/);
    assert.match(errorBtnHtml, /data-variant="destructive"/);

    const rollingHtml = renderToStaticMarkup(
      React.createElement(rollingNumberMod.ToneRollingNumber, {
        value: 42890,
        prefix: "$",
        decimals: 0,
      }),
    );
    assert.match(rollingHtml, /data-slot="rolling-number"/);
    assert.match(rollingHtml, /tone-tabular/);
    assert.match(rollingHtml, /tabular-nums/);
    assert.match(rollingHtml, /font-variant-numeric:tabular-nums/);

    const ringHtml = renderToStaticMarkup(
      React.createElement(progressRingMod.ToneProgressRing, {
        value: 82,
        size: "sm",
        tone: "completion",
        showValue: true,
        label: "Completion",
      }),
    );
    assert.match(ringHtml, /data-slot="progress-ring"/);
    assert.match(ringHtml, /data-tone="success"/);
    assert.match(ringHtml, /role="progressbar"/);
    assert.match(ringHtml, /tabular-nums/);
    assert.match(ringHtml, /min-w-\[3\.5ch\]/);
  });
});
