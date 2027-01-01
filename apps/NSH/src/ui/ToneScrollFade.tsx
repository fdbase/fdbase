/**
 * ToneScrollFade — GPUI-compatible top/bottom soft scroll edge fades (ZC-25).
 *
 * NSH GPUI does NOT paint CSS `maskImage`; instead, this overlay draws `pointerEvents="none"`
 * `backgroundImage: linear-gradient(...)` strips matched to the active theme surface token
 * (`background`, `surface`, `sidebar`, `card`, `panel`, `popover`, `sheet`, `code-bg`).
 * Fades in/out over 120ms (0ms when `reduceMotion()` is enabled) only on edges with overflow.
 */
import { type JSX, reduceMotion, token, View, type ViewStyle } from "nsh";

export type ToneScrollFadeSurface =
  | "background"
  | "surface"
  | "sidebar"
  | "card"
  | "panel"
  | "popover"
  | "sheet"
  | "code-bg";

export interface ToneScrollFadeProps {
  /** Show top fade edge when scrolled past the top. */
  showTop?: boolean;
  /** Show bottom fade edge when more content exists below the fold. */
  showBottom?: boolean;
  /** Theme surface token to blend into (default `"background"`). */
  surface?: ToneScrollFadeSurface;
  /** Optional explicit hex color (`#RRGGBB` or `#RRGGBBAA`) overriding `surface`. */
  color?: string;
  /** Edge strip height in points (default `20`, clamped to `12..32`). */
  height?: number;
  testID?: string;
}

/**
 * Converts a `#RGB`, `#RRGGBB`, or `#RRGGBBAA` color into an opaque-to-transparent CSS
 * `linear-gradient(...)` string with identical RGB channels so GPUI never interpolates
 * through muddy black/gray midpoints.
 */
export function buildScrollFadeGradient(
  edge: "top" | "bottom",
  colorHex: string,
): string {
  const cleaned = colorHex.trim().replace(/^#/, "");
  let r = 255;
  let g = 255;
  let b = 255;
  if (/^[0-9a-fA-F]{6}([0-9a-fA-F]{2})?$/.test(cleaned)) {
    r = Number.parseInt(cleaned.slice(0, 2), 16);
    g = Number.parseInt(cleaned.slice(2, 4), 16);
    b = Number.parseInt(cleaned.slice(4, 6), 16);
  } else if (/^[0-9a-fA-F]{3}$/.test(cleaned)) {
    r = Number.parseInt(cleaned[0] + cleaned[0], 16);
    g = Number.parseInt(cleaned[1] + cleaned[1], 16);
    b = Number.parseInt(cleaned[2] + cleaned[2], 16);
  }
  const direction = edge === "top" ? "to bottom" : "to top";
  return `linear-gradient(${direction}, rgba(${r}, ${g}, ${b}, 1), rgba(${r}, ${g}, ${b}, 0))`;
}

function resolveSurfaceColor(surface: ToneScrollFadeSurface, explicit?: string): string {
  if (explicit && explicit.trim().length > 0) {
    return explicit.trim();
  }
  try {
    return token(surface);
  } catch {
    return "#FFFFFF";
  }
}

export function ToneScrollFade(props: ToneScrollFadeProps): JSX.Element {
  const edgeHeight = () => {
    const raw = props.height ?? 20;
    if (!Number.isFinite(raw)) return 20;
    return Math.min(32, Math.max(12, Math.round(raw)));
  };

  const baseColor = () => resolveSurfaceColor(props.surface ?? "background", props.color);

  const edgeStyle = (edge: "top" | "bottom", visible: boolean): ViewStyle => ({
    pointerEvents: "none",
    height: edgeHeight(),
    opacity: visible ? 1 : 0,
    backgroundImage: buildScrollFadeGradient(edge, baseColor()),
    transitionProperty: "opacity",
    transitionDuration: reduceMotion() ? 0 : 120,
    transitionTimingFunction: "cubic-bezier(0.22, 1, 0.36, 1)",
  });

  return (
    <View
      testID={props.testID}
      style={{ pointerEvents: "none" }}
      class="absolute inset-0"
    >
      <View
        testID={props.testID ? `${props.testID}-top` : undefined}
        style={edgeStyle("top", Boolean(props.showTop))}
        class="absolute inset-x-0 top-0"
      />
      <View
        testID={props.testID ? `${props.testID}-bottom` : undefined}
        style={edgeStyle("bottom", Boolean(props.showBottom))}
        class="absolute inset-x-0 bottom-0"
      />
    </View>
  );
}
