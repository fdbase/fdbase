import { FileSpreadsheet, Globe2, Palette } from "lucide-react";
import { EXTENSION_ICON_SLUGS } from "../data/extensionIcons";
import type { RegistryEntry } from "../data/registry";

export type ExtensionIconSize = "sm" | "md" | "lg";

interface ExtensionIconProps {
  slug: string;
  species?: RegistryEntry["species"];
  size?: ExtensionIconSize;
  className?: string;
}

const BOX_SIZE: Record<ExtensionIconSize, string> = {
  sm: "h-9 w-9 rounded-[9px]",
  md: "h-11 w-11 rounded-[11px]",
  lg: "h-14 w-14 rounded-[14px]",
};

const GLYPH_SIZE: Record<ExtensionIconSize, string> = {
  sm: "h-4.5 w-4.5",
  md: "h-5 w-5",
  lg: "h-7 w-7",
};

export function ExtensionIcon({
  slug,
  species,
  size = "md",
  className = "",
}: ExtensionIconProps) {
  const box = BOX_SIZE[size];
  const glyph = GLYPH_SIZE[size];
  const hasUpstreamIcon = EXTENSION_ICON_SLUGS.has(slug);

  if (hasUpstreamIcon) {
    return (
      <img
        src={`/icons/extensions/${slug}.svg`}
        alt=""
        aria-hidden="true"
        width={48}
        height={48}
        loading="lazy"
        decoding="async"
        className={`block shrink-0 select-none shadow-[var(--tone-shadow-xs)] ${box} ${className}`}
      />
    );
  }

  return (
    <span
      aria-hidden="true"
      className={`inline-flex shrink-0 items-center justify-center border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] text-[var(--tone-ink-secondary)] select-none ${box} ${className}`}
    >
      {species === "template" ? (
        <FileSpreadsheet className={glyph} strokeWidth={1.7} />
      ) : species === "theme" ? (
        <Palette className={glyph} strokeWidth={1.7} />
      ) : (
        <Globe2 className={glyph} strokeWidth={1.7} />
      )}
    </span>
  );
}
