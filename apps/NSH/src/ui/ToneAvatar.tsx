/**
 * ToneAvatar — Restrained Tone Ink identity avatar (circle or Apple G² squircle)
 * with graceful image fallback, CJK-aware initials, and unclipped status dot.
 */
import { effect, Image, type JSX, signal, Text, View, type ViewStyle } from "nsh";
import { G2 } from "./motion";

export type AvatarTone = "auto" | "ink" | "slate" | "cobalt" | "sage" | "amber" | "plum";
export type ResolvedAvatarTone = Exclude<AvatarTone, "auto">;
export type ToneAvatarSize = "xs" | "sm" | "md" | "lg" | "xl";
export type ToneAvatarShape = "circle" | "squircle";

export const AVATAR_TONE_SWATCHES: readonly {
  tone: ResolvedAvatarTone;
  bg: string;
  fg: string;
}[] = [
  { tone: "ink", bg: "#2B2B2B", fg: "#FFFFFF" },
  { tone: "slate", bg: "#3F4756", fg: "#FFFFFF" },
  { tone: "cobalt", bg: "#1D4ED8", fg: "#FFFFFF" },
  { tone: "sage", bg: "#256046", fg: "#FFFFFF" },
  { tone: "amber", bg: "#9A5212", fg: "#FFFFFF" },
  { tone: "plum", bg: "#5B3A7A", fg: "#FFFFFF" },
] as const;

const RESOLVED_TONES: readonly ResolvedAvatarTone[] = [
  "ink",
  "slate",
  "cobalt",
  "sage",
  "amber",
  "plum",
];

const SWATCH_MAP: Record<ResolvedAvatarTone, { bg: string; fg: string }> = {
  ink: { bg: "#2B2B2B", fg: "#FFFFFF" },
  slate: { bg: "#3F4756", fg: "#FFFFFF" },
  cobalt: { bg: "#1D4ED8", fg: "#FFFFFF" },
  sage: { bg: "#256046", fg: "#FFFFFF" },
  amber: { bg: "#9A5212", fg: "#FFFFFF" },
  plum: { bg: "#5B3A7A", fg: "#FFFFFF" },
};

const SIZE_PX: Record<ToneAvatarSize, number> = {
  xs: 24,
  sm: 28,
  md: 32,
  lg: 40,
  xl: 56,
};

const SQUIRCLE_RADIUS_CLASS: Record<ToneAvatarSize, string> = {
  xs: "rounded-[8px]",
  sm: "rounded-[8px]",
  md: "rounded-[10px]",
  lg: "rounded-[12px]",
  xl: "rounded-[16px]",
};

const FONT_CLASS: Record<ToneAvatarSize, string> = {
  xs: "text-xs",
  sm: "text-xs",
  md: "text-xs",
  lg: "text-base",
  xl: "text-xl",
};

const DOT_SIZE_CLASS: Record<ToneAvatarSize, string> = {
  xs: "w-2.5 h-2.5",
  sm: "w-2.5 h-2.5",
  md: "w-2.5 h-2.5",
  lg: "w-3 h-3",
  xl: "w-3.5 h-3.5",
};

const STATUS_DOT_COLOR: Record<"unread" | "failed" | "needs-you" | "online", string> = {
  "needs-you": "bg-warning",
  failed: "bg-dot-failed",
  online: "bg-added",
  unread: "bg-foreground",
};

const CJK_CHAR_RE = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]/;
const CJK_GLOBAL_RE = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]/g;

/**
 * Resolves concise initials for an avatar badge:
 * - CJK-leading / CJK-dominant names return a single clean character so 24/28px circles stay airy.
 * - Multi-word Latin names return the first letters of the first two words (e.g. `Alex Chen` -> `AC`).
 * - Single-word Latin names return the first two characters uppercased (e.g. `FDBase` -> `FD`).
 * - Empty input falls back to `"FD"`.
 */
export function resolveAvatarInitials(name: string): string {
  const trimmed = (name ?? "").trim();
  if (!trimmed) return "FD";

  const firstCjk = trimmed.match(CJK_CHAR_RE)?.[0];
  if (firstCjk) {
    const compact = trimmed.replace(/\s+/g, "");
    const cjkCount = trimmed.match(CJK_GLOBAL_RE)?.length ?? 0;
    if (CJK_CHAR_RE.test(trimmed[0] ?? "") || cjkCount * 2 >= compact.length) {
      return firstCjk;
    }
  }

  const words = trimmed
    .split(/[\s._-]+/)
    .map((word) => word.replace(/^[^A-Za-z0-9]+|[^A-Za-z0-9]+$/g, ""))
    .filter((word) => word.length > 0);

  if (words.length >= 2) {
    return `${words[0][0]}${words[1][0]}`.toUpperCase();
  }
  if (words.length === 1) {
    return words[0].slice(0, 2).toUpperCase();
  }
  return firstCjk ?? Array.from(trimmed).slice(0, 2).join("").toUpperCase();
}

/**
 * Deterministically maps a seed string to one of the 6 Tone Ink avatar palettes via FNV-1a,
 * honoring a valid non-`"auto"` preferred tone when supplied.
 */
export function resolveAvatarTone(
  seed: string,
  preferred?: AvatarTone | null,
): ResolvedAvatarTone {
  if (
    preferred &&
    preferred !== "auto" &&
    (RESOLVED_TONES as readonly string[]).includes(preferred)
  ) {
    return preferred;
  }

  const input = (seed ?? "").trim() || "fdbase";
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  const idx = (hash >>> 0) % RESOLVED_TONES.length;
  return RESOLVED_TONES[idx] ?? "ink";
}

export interface ToneAvatarProps {
  name: string;
  seed?: string;
  src?: string | null;
  tone?: AvatarTone | null;
  size?: ToneAvatarSize;
  shape?: ToneAvatarShape;
  active?: boolean;
  statusDot?: "none" | "unread" | "failed" | "needs-you" | "online";
  statusRingClass?: string;
  testID?: string;
  class?: string;
}

export function ToneAvatar(props: ToneAvatarProps): JSX.Element {
  const failedSrc = signal<string | null>(null);

  const sizeKey = () => props.size ?? "md";
  const px = () => SIZE_PX[sizeKey()];
  const shape = () => props.shape ?? "circle";
  const radiusClass = () =>
    shape() === "squircle" ? SQUIRCLE_RADIUS_CLASS[sizeKey()] : "rounded-full";
  const src = () => (props.src ?? "").trim();

  effect(() => {
    const current = src();
    if (failedSrc() !== null && failedSrc() !== current) {
      failedSrc.set(null);
    }
  });

  const showImage = () => src().length > 0 && failedSrc() !== src();
  const resolvedTone = () => resolveAvatarTone(props.seed ?? props.name ?? "", props.tone);
  const swatch = () => SWATCH_MAP[resolvedTone()];
  const isInk = () => resolvedTone() === "ink";
  const initials = () => resolveAvatarInitials(props.name);
  const statusDot = () => props.statusDot ?? "none";
  const statusDotColor = () => {
    const dot = statusDot();
    return dot === "none" ? "" : STATUS_DOT_COLOR[dot];
  };

  const surfaceStyle = (): ViewStyle => {
    const base: ViewStyle = shape() === "squircle" ? { ...G2 } : {};
    if (!showImage() && !isInk()) {
      base.backgroundColor = swatch().bg;
    }
    return base;
  };

  return (
    <View
      testID={props.testID}
      style={{ width: px(), height: px() }}
      class={`relative shrink-0 ${props.class ?? ""}`}
    >
      <View
        style={surfaceStyle()}
        class={`w-full h-full items-center justify-center overflow-hidden ${radiusClass()} ${props.active ? "border border-foreground" : "border border-outline"} ${!showImage() && isInk() ? "bg-tint-strong" : ""}`}
      >
        <If
          when={showImage()}
          else={
            <Text
              style={isInk() ? undefined : { color: swatch().fg }}
              class={`font-semibold ${FONT_CLASS[sizeKey()]} ${isInk() ? "text-foreground" : ""}`}
            >
              {initials()}
            </Text>
          }
        >
          <Image
            src={src()}
            class="w-full h-full"
            style={{ width: px(), height: px(), objectFit: "cover" }}
            onError={() => {
              const failing = src();
              if (failing) failedSrc.set(failing);
            }}
          />
        </If>
      </View>

      <If when={statusDot() !== "none"}>
        <View
          class={`absolute -right-0.5 -bottom-0.5 rounded-full border-2 ${DOT_SIZE_CLASS[sizeKey()]} ${props.statusRingClass ?? "border-chrome"} ${statusDotColor()}`}
        />
      </If>
    </View>
  );
}
