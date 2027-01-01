/**
 * Cover presets registry for `WorkspacePageChrome`:
 * - 6 Nano Banana built-in widescreen minimalist covers (`preset:dusk` .. `preset:silk`)
 * - 8 restrained Tone-UI-aligned CSS `linear-gradient(...)` presets (`gradient:*`)
 * - Light/dark theme recommendations (`themeHint`) & custom URL normalization helpers
 */
import type { ImageAsset } from "nsh";
import coverArch from "../../../../assets/covers/cover-arch.jpg";
import coverDusk from "../../../../assets/covers/cover-dusk.jpg";
import coverFjord from "../../../../assets/covers/cover-fjord.jpg";
import coverMist from "../../../../assets/covers/cover-mist.jpg";
import coverSage from "../../../../assets/covers/cover-sage.jpg";
import coverSilk from "../../../../assets/covers/cover-silk.jpg";
import { apiClient } from "../../../lib/api";
import type { ChromeCopy } from "./chromeI18n";

export type CoverThemeHint = "light" | "dark" | "both";
export type CoverThemeFilter = "all" | "light" | "dark";

export interface CoverImagePreset {
  id: `preset:${string}`;
  slug: string;
  assetPath: string;
  asset: ImageAsset;
  labelKey: keyof ChromeCopy;
  /** Subtle fallback tone behind image while decoding. */
  fallbackColor: string;
  /** Recommended appearance mode for optimal contrast & visual harmony. */
  themeHint: CoverThemeHint;
}

export interface CoverGradientPreset {
  id: `gradient:${string}`;
  slug: string;
  css: string;
  labelKey: keyof ChromeCopy;
  /** Recommended appearance mode for optimal contrast & visual harmony. */
  themeHint: CoverThemeHint;
}

export const COVER_IMAGE_PRESETS: readonly CoverImagePreset[] = [
  {
    id: "preset:dusk",
    slug: "dusk",
    assetPath: "assets/covers/cover-dusk.jpg",
    asset: coverDusk,
    labelKey: "coverPresetDusk",
    fallbackColor: "#3A323A",
    themeHint: "dark",
  },
  {
    id: "preset:mist",
    slug: "mist",
    assetPath: "assets/covers/cover-mist.jpg",
    asset: coverMist,
    labelKey: "coverPresetMist",
    fallbackColor: "#CFD8E0",
    themeHint: "light",
  },
  {
    id: "preset:arch",
    slug: "arch",
    assetPath: "assets/covers/cover-arch.jpg",
    asset: coverArch,
    labelKey: "coverPresetArch",
    fallbackColor: "#D8D4CE",
    themeHint: "light",
  },
  {
    id: "preset:sage",
    slug: "sage",
    assetPath: "assets/covers/cover-sage.jpg",
    asset: coverSage,
    labelKey: "coverPresetSage",
    fallbackColor: "#C7D2C8",
    themeHint: "both",
  },
  {
    id: "preset:fjord",
    slug: "fjord",
    assetPath: "assets/covers/cover-fjord.jpg",
    asset: coverFjord,
    labelKey: "coverPresetFjord",
    fallbackColor: "#2C4251",
    themeHint: "dark",
  },
  {
    id: "preset:silk",
    slug: "silk",
    assetPath: "assets/covers/cover-silk.jpg",
    asset: coverSilk,
    labelKey: "coverPresetSilk",
    fallbackColor: "#DDD5CB",
    themeHint: "light",
  },
] as const;

export const COVER_GRADIENT_PRESETS: readonly CoverGradientPreset[] = [
  {
    id: "gradient:dusk",
    slug: "dusk",
    css: "linear-gradient(135deg, #2D2A32 0%, #5B4B56 48%, #B7968E 100%)",
    labelKey: "gradDusk",
    themeHint: "dark",
  },
  {
    id: "gradient:mist",
    slug: "mist",
    css: "linear-gradient(135deg, #DCE3EA 0%, #EEF1F4 52%, #C9D2DC 100%)",
    labelKey: "gradMist",
    themeHint: "light",
  },
  {
    id: "gradient:slate",
    slug: "slate",
    css: "linear-gradient(135deg, #1E242B 0%, #343F4B 55%, #526171 100%)",
    labelKey: "gradSlate",
    themeHint: "dark",
  },
  {
    id: "gradient:sage",
    slug: "sage",
    css: "linear-gradient(135deg, #D5DED6 0%, #E7ECE6 50%, #BAC9BC 100%)",
    labelKey: "gradSage",
    themeHint: "both",
  },
  {
    id: "gradient:linen",
    slug: "linen",
    css: "linear-gradient(135deg, #ECE5DC 0%, #F5F0EA 55%, #D9CFC2 100%)",
    labelKey: "gradLinen",
    themeHint: "light",
  },
  {
    id: "gradient:fjord",
    slug: "fjord",
    css: "linear-gradient(135deg, #1E3240 0%, #395569 52%, #7D99AB 100%)",
    labelKey: "gradFjord",
    themeHint: "dark",
  },
  {
    id: "gradient:clay",
    slug: "clay",
    css: "linear-gradient(135deg, #C7A693 0%, #DFCBC0 52%, #9B7767 100%)",
    labelKey: "gradClay",
    themeHint: "both",
  },
  {
    id: "gradient:ink",
    slug: "ink",
    css: "linear-gradient(135deg, #141416 0%, #26272B 55%, #3C3E45 100%)",
    labelKey: "gradInk",
    themeHint: "dark",
  },
] as const;

export type ResolvedCover =
  | { kind: "none" }
  | { kind: "preset"; id: string; asset: ImageAsset; preset: CoverImagePreset }
  | { kind: "gradient"; id: string; css: string; preset: CoverGradientPreset }
  | { kind: "image"; src: string };

/** Filters image or gradient cover presets by recommended light/dark appearance mode. */
export function filterCoversByTheme<T extends { themeHint: CoverThemeHint }>(
  presets: readonly T[],
  filter: CoverThemeFilter,
): T[] {
  if (filter === "all") return [...presets];
  return presets.filter((p) => p.themeHint === filter || p.themeHint === "both");
}

/** Clamps vertical focal offset to `[0, 1]` with `0.5` centered default. */
export function clampCoverPosition(position: number | null | undefined): number {
  if (typeof position !== "number" || !Number.isFinite(position)) return 0.5;
  return Math.max(0, Math.min(1, Math.round(position * 100) / 100));
}

/** Resolves a stored `cover_url` string into a renderable preset, gradient, or image URI. */
export function resolveCoverSource(coverUrl: string | null | undefined): ResolvedCover {
  const raw = (coverUrl ?? "").trim();
  if (!raw) return { kind: "none" };

  const imagePreset = COVER_IMAGE_PRESETS.find(
    (p) => p.id === raw || p.assetPath === raw || raw.endsWith(`/${p.assetPath}`),
  );
  if (imagePreset) {
    return { kind: "preset", id: imagePreset.id, asset: imagePreset.asset, preset: imagePreset };
  }

  const gradPreset = COVER_GRADIENT_PRESETS.find((g) => g.id === raw);
  if (gradPreset) {
    return { kind: "gradient", id: gradPreset.id, css: gradPreset.css, preset: gradPreset };
  }

  if (raw.startsWith("linear-gradient(")) {
    return {
      kind: "gradient",
      id: raw,
      css: raw,
      preset: COVER_GRADIENT_PRESETS[0],
    };
  }

  const normalized = normalizeCustomCoverUrl(raw);
  if (!normalized) return { kind: "none" };
  // Resolve `fdb://<space>/file/<id>` (uploaded local cover image) to authenticated download URL
  const fdbFileMatch = /^fdb:\/\/[^/]+\/(?:file|files|kb)\/([^/?#]+)/i.exec(normalized);
  if (fdbFileMatch?.[1]) {
    return { kind: "image", src: apiClient.getKbDownloadUrl(fdbFileMatch[1]) };
  }
  return { kind: "image", src: normalized };
}

/** Sanitizes user-supplied cover image URLs (aligns with backend `preset:*` / `gradient:*` / `fdb://` / `https://`). */
export function normalizeCustomCoverUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/^(javascript|vbscript|data|http):/i.test(trimmed)) return null;
  if (trimmed.startsWith("preset:") || trimmed.startsWith("gradient:")) {
    return trimmed;
  }
  if (/^(https:\/\/|fdb:\/\/|file:\/\/|asset:\/)/i.test(trimmed)) {
    return trimmed;
  }
  if (trimmed.startsWith("/")) {
    return `file://${trimmed}`;
  }
  if (/^[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}(\/|$)/.test(trimmed)) {
    return `https://${trimmed}`;
  }
  return null;
}

/**
 * Picks a random cover (defaults to the 6 Nano Banana art presets), avoiding repeating `currentCoverUrl`.
 */
export function pickRandomCover(
  currentCoverUrl?: string | null,
  pool: "gallery" | "all" = "gallery",
  theme: CoverThemeFilter = "all",
): string {
  const imagePool = filterCoversByTheme(COVER_IMAGE_PRESETS, theme).map((p) => p.id);
  const gradPool = filterCoversByTheme(COVER_GRADIENT_PRESETS, theme).map((g) => g.id);
  const candidates = pool === "all" ? [...imagePool, ...gradPool] : imagePool;
  const filtered = candidates.filter((id) => id !== currentCoverUrl);
  const list = filtered.length > 0 ? filtered : candidates;
  const idx = Math.floor(Math.random() * list.length);
  return list[idx] ?? COVER_IMAGE_PRESETS[0].id;
}

/** Subtle deterministic preview backdrop for Notion gallery cards without body text. */
export function galleryCardBackdropForId(id: string): string {
  let hash = 0;
  for (let i = 0; i < id.length; i += 1) {
    hash = (hash * 31 + id.charCodeAt(i)) | 0;
  }
  const presets = [
    COVER_GRADIENT_PRESETS[1].css, // mist
    COVER_GRADIENT_PRESETS[3].css, // sage
    COVER_GRADIENT_PRESETS[4].css, // linen
    COVER_GRADIENT_PRESETS[6].css, // clay
  ];
  return presets[Math.abs(hash) % presets.length];
}
