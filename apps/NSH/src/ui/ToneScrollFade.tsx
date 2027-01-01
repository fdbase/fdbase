/**
 * ToneScrollFade — GPUI-safe top/bottom scroll edge fade (`ZC-25`).
 *
 * Uses absolutely positioned `pointerEvents="none"` `linear-gradient` overlays
 * (never CSS `maskImage`, which GPUI does not draw). Each edge fades in over 120ms
 * (0ms under `reduceMotion()`) only when overflow exists in that direction.
 */
import { type JSX, reduceMotion, View, type ViewStyle } from "nsh";
import themeJson from "../../theme.json";

export type ToneScrollFadeSurface =
  | "background"
  | "surface"
  | "sidebar"
  | "card"
  | "popover"
  | "panel";

export interface ToneScrollFadeProps {
  /** Whether content overflows above the top edge. */
  showTop?: boolean;
  /** Whether content overflows below the bottom edge. */
  showBottom?: boolean;
  /** Height of each fade strip in px (clamped to 18..24px, default 20px). */
  height?: number;
  /** Theme surface token matching the scroll container background (default `"background"`). */
  surface?: ToneScrollFadeSurface;
  /** Explicit opaque color override (e.g. `"#FFFFFF"` or `"#161616"`). */
  surfaceColor?: string;
  /** Current appearance mode (`"light"` | `"dark"`, defaults to `"light"` when `surfaceColor` omitted). */
  appearance?: "light" | "dark";
  testID?: string;
}

function clampFadeHeight(raw?: number): number {
  const n = typeof raw === "number" && Number.isFinite(raw) ? Math.round(raw) : 20;
  return Math.min(24, Math.max(18, n));
}

function resolveSurfaceHex(
  surface: ToneScrollFadeSurface,
  appearance: "light" | "dark",
  override?: string,
): string {
  if (override && override.trim().length > 0) {
    return override.trim();
  }
  const palette = themeJson.cssVars[appearance] as unknown as Record<string, string>;
  return palette[surface] ?? palette.background ?? (appearance === "dark" ? "#161616" : "#FFFFFF");
}

function buildEdgeStyle(
  direction: "top" | "bottom",
  color: string,
  height: number,
  visible: boolean,
): ViewStyle {
  const angle = direction === "top" ? "180deg" : "0deg";
  return {
    pointerEvents: "none",
    height,
    opacity: visible ? 1 : 0,
    backgroundImage: `linear-gradient(${angle}, ${color} 0%, rgba(0, 0, 0, 0) 100%)`,
    ...(reduceMotion()
      ? {}
      : {
          transitionProperty: "opacity",
          transitionDuration: 120,
          transitionTimingFunction: "cubic-bezier(0.22, 1, 0.36, 1)",
        }),
  };
}

export function ToneScrollFade(props: ToneScrollFadeProps): JSX.Element {
  const h = () => clampFadeHeight(props.height);
  const color = () =>
    resolveSurfaceHex(
      props.surface ?? "background",
      props.appearance ?? "light",
      props.surfaceColor,
    );

  return (
    <View
      style={{ pointerEvents: "none" }}
      testID={props.testID}
      class="absolute inset-0"
    >
      <View
        testID={props.testID ? `${props.testID}-top` : undefined}
        style={buildEdgeStyle("top", color(), h(), Boolean(props.showTop))}
        class="absolute top-0 left-0 right-0"
      />
      <View
        testID={props.testID ? `${props.testID}-bottom` : undefined}
        style={buildEdgeStyle("bottom", color(), h(), Boolean(props.showBottom))}
        class="absolute bottom-0 left-0 right-0"
      />
    </View>
  );
}
