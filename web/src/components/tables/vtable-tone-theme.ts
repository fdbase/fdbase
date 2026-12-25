/**
 * Runtime Tone UI v1.3 -> VisActor VTable / VTable-Gantt Canvas theme bridge.
 *
 * Strictly zero hardcoded hex color literals in source: every Canvas color and font
 * is resolved dynamically from `:root` `--tone-*` CSS custom properties at runtime,
 * and kept reactive to light/dark & white-label theme changes via `MutationObserver`.
 *
 * Kept free of `@/` path aliases so `node --test` can import and verify it directly.
 */

import type { ConditionalFormatTone } from "../../lib/tables-ux.ts";

export interface VTableTonePalette {
  bgSurface: string;
  bgSubtle: string;
  bgHover: string;
  bgSelected: string;
  bgMuted: string;
  ink: string;
  inkSecondary: string;
  inkMuted: string;
  inkFaint: string;
  border: string;
  borderSubtle: string;
  borderStrong: string;
  accent: string;
  accentSolid: string;
  accentSoft: string;
  dangerSoft: string;
  dangerInk: string;
  dangerSolid: string;
  warningSoft: string;
  warningInk: string;
  warningSolid: string;
  successSoft: string;
  successInk: string;
  successSolid: string;
  infoSoft: string;
  infoInk: string;
  infoSolid: string;
  fontSans: string;
  fontMono: string;
}

const FALLBACK_LIGHT_PALETTE: VTableTonePalette = {
  bgSurface: "rgb(255, 255, 255)",
  bgSubtle: "rgb(250, 250, 250)",
  bgHover: "rgba(9, 9, 11, 0.04)",
  bgSelected: "rgba(9, 9, 11, 0.06)",
  bgMuted: "rgba(9, 9, 11, 0.045)",
  ink: "rgb(20, 20, 22)",
  inkSecondary: "rgb(63, 63, 70)",
  inkMuted: "rgb(113, 113, 122)",
  inkFaint: "rgb(161, 161, 170)",
  border: "rgb(228, 228, 231)",
  borderSubtle: "rgb(235, 235, 238)",
  borderStrong: "rgb(212, 212, 216)",
  accent: "rgb(0, 111, 202)",
  accentSolid: "rgb(0, 104, 192)",
  accentSoft: "rgba(0, 111, 202, 0.12)",
  dangerSoft: "rgba(220, 38, 38, 0.1)",
  dangerInk: "rgb(185, 28, 28)",
  dangerSolid: "rgb(220, 38, 38)",
  warningSoft: "rgba(217, 119, 6, 0.12)",
  warningInk: "rgb(180, 83, 9)",
  warningSolid: "rgb(217, 119, 6)",
  successSoft: "rgba(22, 163, 74, 0.12)",
  successInk: "rgb(21, 128, 61)",
  successSolid: "rgb(22, 163, 74)",
  infoSoft: "rgba(2, 132, 199, 0.12)",
  infoInk: "rgb(3, 105, 161)",
  infoSolid: "rgb(2, 132, 199)",
  fontSans: "Inter, system-ui, sans-serif",
  fontMono: "IBM Plex Mono, ui-monospace, monospace",
};

function readCssToken(
  style: CSSStyleDeclaration | null,
  tokenName: string,
  fallback: string,
  probeEl?: HTMLElement | null,
): string {
  if (!style) return fallback;
  const raw = style.getPropertyValue(tokenName).trim();
  if (!raw) return fallback;
  // Canvas 2D cannot parse `var(...)` or `color-mix(...)` in some runtimes; resolve via computed style when needed
  if (
    probeEl &&
    typeof window !== "undefined" &&
    typeof window.getComputedStyle === "function" &&
    (raw.includes("var(") || raw.includes("color-mix("))
  ) {
    probeEl.style.color = "";
    probeEl.style.color = raw;
    const resolved = window.getComputedStyle(probeEl).color?.trim();
    if (resolved) return resolved;
  }
  return raw;
}

/**
 * Dynamically reads all `--tone-*` CSS custom properties from `document.documentElement`
 * (or an explicit root element) for Canvas rendering.
 */
export function resolveVTableTonePalette(root?: Element | null): VTableTonePalette {
  const target = root ?? (typeof document !== "undefined" ? document.documentElement : null);
  const style =
    target && typeof window !== "undefined" && typeof window.getComputedStyle === "function"
      ? window.getComputedStyle(target)
      : null;

  let probeEl: HTMLElement | null = null;
  if (typeof document !== "undefined" && document.body) {
    probeEl = document.createElement("span");
    probeEl.style.position = "fixed";
    probeEl.style.visibility = "hidden";
    probeEl.style.pointerEvents = "none";
    document.body.appendChild(probeEl);
  }

  try {
    const read = (token: string, fallback: string) => readCssToken(style, token, fallback, probeEl);
    return {
      bgSurface: read("--tone-bg-surface", FALLBACK_LIGHT_PALETTE.bgSurface),
      bgSubtle: read("--tone-bg-subtle", FALLBACK_LIGHT_PALETTE.bgSubtle),
      bgHover: read("--tone-bg-hover", FALLBACK_LIGHT_PALETTE.bgHover),
      bgSelected: read("--tone-bg-selected", FALLBACK_LIGHT_PALETTE.bgSelected),
      bgMuted: read("--tone-bg-muted", FALLBACK_LIGHT_PALETTE.bgMuted),
      ink: read("--tone-ink", FALLBACK_LIGHT_PALETTE.ink),
      inkSecondary: read("--tone-ink-secondary", FALLBACK_LIGHT_PALETTE.inkSecondary),
      inkMuted: read("--tone-ink-muted", FALLBACK_LIGHT_PALETTE.inkMuted),
      inkFaint: read("--tone-ink-faint", FALLBACK_LIGHT_PALETTE.inkFaint),
      border: read("--tone-border", FALLBACK_LIGHT_PALETTE.border),
      borderSubtle: read("--tone-border-subtle", FALLBACK_LIGHT_PALETTE.borderSubtle),
      borderStrong: read("--tone-border-strong", FALLBACK_LIGHT_PALETTE.borderStrong),
      accent: read("--tone-accent", FALLBACK_LIGHT_PALETTE.accent),
      accentSolid: read("--tone-accent-solid", FALLBACK_LIGHT_PALETTE.accentSolid),
      accentSoft: read("--tone-accent-soft", FALLBACK_LIGHT_PALETTE.accentSoft),
      dangerSoft: read("--tone-danger-soft", FALLBACK_LIGHT_PALETTE.dangerSoft),
      dangerInk: read("--tone-danger-ink", FALLBACK_LIGHT_PALETTE.dangerInk),
      dangerSolid: read("--tone-danger-solid", FALLBACK_LIGHT_PALETTE.dangerSolid),
      warningSoft: read("--tone-warning-soft", FALLBACK_LIGHT_PALETTE.warningSoft),
      warningInk: read("--tone-warning-ink", FALLBACK_LIGHT_PALETTE.warningInk),
      warningSolid: read("--tone-warning-solid", FALLBACK_LIGHT_PALETTE.warningSolid),
      successSoft: read("--tone-success-soft", FALLBACK_LIGHT_PALETTE.successSoft),
      successInk: read("--tone-success-ink", FALLBACK_LIGHT_PALETTE.successInk),
      successSolid: read("--tone-success-solid", FALLBACK_LIGHT_PALETTE.successSolid),
      infoSoft: read("--tone-info-soft", FALLBACK_LIGHT_PALETTE.infoSoft),
      infoInk: read("--tone-info-ink", FALLBACK_LIGHT_PALETTE.infoInk),
      infoSolid: read("--tone-info-solid", FALLBACK_LIGHT_PALETTE.infoSolid),
      fontSans: read("--tone-font-sans", FALLBACK_LIGHT_PALETTE.fontSans),
      fontMono: read("--tone-font-mono", FALLBACK_LIGHT_PALETTE.fontMono),
    };
  } finally {
    probeEl?.remove();
  }
}

/**
 * Maps a Tone UI semantic conditional formatting tone to Canvas background & foreground colors.
 */
export function resolveConditionalToneColors(
  tone: ConditionalFormatTone,
  palette: VTableTonePalette,
): { bgColor: string; color: string } {
  switch (tone) {
    case "danger":
      return { bgColor: palette.dangerSoft, color: palette.dangerInk };
    case "warning":
      return { bgColor: palette.warningSoft, color: palette.warningInk };
    case "success":
      return { bgColor: palette.successSoft, color: palette.successInk };
    case "info":
      return { bgColor: palette.infoSoft, color: palette.infoInk };
    case "accent":
      return { bgColor: palette.accentSoft, color: palette.accent };
  }
}

/**
 * Builds a complete VisActor VTable `theme` configuration strictly from the Tone palette.
 * Enforces minimum 12px font size, hairline Tone borders, and zero glow / neon clutter.
 */
export function resolveVTableToneTheme(palette: VTableTonePalette = resolveVTableTonePalette()) {
  return {
    underlayBackgroundColor: palette.bgSurface,
    defaultStyle: {
      fontFamily: palette.fontSans,
      fontSize: 13,
      fontWeight: 400,
      color: palette.inkSecondary,
      bgColor: palette.bgSurface,
      borderColor: palette.borderSubtle,
      borderLineWidth: 1,
      padding: [6, 12, 6, 12],
      textOverflow: "ellipsis",
    },
    headerStyle: {
      fontFamily: palette.fontSans,
      fontSize: 12,
      fontWeight: 600,
      color: palette.inkMuted,
      bgColor: palette.bgSubtle,
      borderColor: palette.border,
      borderLineWidth: 1,
      hover: {
        cellBgColor: palette.bgHover,
      },
      frameStyle: {
        borderColor: palette.border,
        borderLineWidth: [0, 0, 1, 0],
      },
    },
    bodyStyle: {
      fontFamily: palette.fontSans,
      fontSize: 13,
      fontWeight: 400,
      color: palette.ink,
      bgColor: palette.bgSurface,
      borderColor: palette.borderSubtle,
      borderLineWidth: 1,
      hover: {
        cellBgColor: palette.bgHover,
        inlineRowBgColor: palette.bgHover,
      },
    },
    groupTitleStyle: {
      fontFamily: palette.fontSans,
      fontSize: 13,
      fontWeight: 600,
      color: palette.ink,
      bgColor: palette.bgSubtle,
      borderColor: palette.border,
      borderLineWidth: 1,
    },
    selectionStyle: {
      cellBgColor: palette.bgSelected,
      cellBorderColor: palette.accent,
      cellBorderLineWidth: 2,
    },
    frozenColumnLine: {
      shadow: {
        width: 4,
        startColor: palette.borderSubtle,
        endColor: "rgba(0, 0, 0, 0)",
      },
    },
    frameStyle: {
      borderColor: palette.border,
      borderLineWidth: 0,
    },
    scrollStyle: {
      scrollRailColor: palette.bgSubtle,
      scrollSliderColor: palette.borderStrong,
      hoverOn: true,
      width: 8,
    },
  };
}

/**
 * Builds a complete VisActor VTable-Gantt theme configuration from the Tone palette.
 */
export function resolveGanttToneTheme(palette: VTableTonePalette = resolveVTableTonePalette()) {
  return {
    tableTheme: resolveVTableToneTheme(palette),
    timelineHeader: {
      backgroundColor: palette.bgSubtle,
      horizontalLine: {
        lineWidth: 1,
        lineColor: palette.border,
      },
      verticalLine: {
        lineWidth: 1,
        lineColor: palette.borderSubtle,
      },
      textColor: palette.inkMuted,
      fontFamily: palette.fontSans,
    },
    grid: {
      backgroundColor: palette.bgSurface,
      weekendBackgroundColor: palette.bgSubtle,
      horizontalLine: {
        lineWidth: 1,
        lineColor: palette.borderSubtle,
      },
      verticalLine: {
        lineWidth: 1,
        lineColor: palette.borderSubtle,
      },
    },
    taskBar: {
      barColor: palette.accentSoft,
      completedBarColor: palette.accentSolid,
      barBorderColor: palette.accent,
      labelColor: palette.ink,
      milestoneColor: palette.warningSolid,
    },
    markLineColor: palette.dangerSolid,
    frameBorderColor: palette.border,
  };
}

/**
 * Watches `document.documentElement` theme attributes (`class`, `data-theme`, `data-brand`, `style`)
 * and OS `prefers-color-scheme` changes, re-resolving the Tone Canvas palette on change.
 */
export function observeToneThemeChanges(
  onChange: (palette: VTableTonePalette) => void,
  root?: Element | null,
): () => void {
  const target = root ?? (typeof document !== "undefined" ? document.documentElement : null);
  if (!target) return () => {};

  const notify = () => {
    onChange(resolveVTableTonePalette(target));
  };

  let observer: MutationObserver | null = null;
  if (typeof MutationObserver !== "undefined") {
    observer = new MutationObserver(() => {
      notify();
    });
    observer.observe(target, {
      attributes: true,
      attributeFilter: ["class", "data-theme", "data-brand", "data-surface", "style"],
    });
  }

  let mql: MediaQueryList | null = null;
  const handleMedia = () => notify();
  if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
    mql = window.matchMedia("(prefers-color-scheme: dark)");
    if (typeof mql.addEventListener === "function") {
      mql.addEventListener("change", handleMedia);
    }
  }

  return () => {
    observer?.disconnect();
    if (mql && typeof mql.removeEventListener === "function") {
      mql.removeEventListener("change", handleMedia);
    }
  };
}
