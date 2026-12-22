import { useState } from "react";

import { extractProviderInitial, resolveProviderLogoMode } from "@/lib/gateway-presets";
import { toneCn } from "@/lib/tone-cn";
import type { CatalogIconFrame, CatalogIconTone } from "@/types";

export interface ProviderLogoProps {
  name: string;
  iconPath?: string | null;
  iconTone?: CatalogIconTone | string;
  iconFrame?: CatalogIconFrame | string;
  size?: number;
  className?: string;
}

export function ProviderLogo({
  name,
  iconPath,
  iconTone = "",
  iconFrame = "none",
  size = 20,
  className,
}: ProviderLogoProps) {
  const [failedPath, setFailedPath] = useState<string | null>(null);

  const normalizedPath = (iconPath || "").trim();
  const failed = Boolean(normalizedPath) && failedPath === normalizedPath;
  const mode = resolveProviderLogoMode({ iconPath: normalizedPath, iconTone, failed });

  if (mode === "mono-mask") {
    return (
      <span
        aria-hidden="true"
        style={{ width: size, height: size }}
        className={toneCn("relative inline-flex shrink-0 items-center justify-center", className)}
      >
        <img
          src={normalizedPath}
          alt=""
          width={1}
          height={1}
          aria-hidden="true"
          onError={() => setFailedPath(normalizedPath)}
          className="pointer-events-none absolute h-0 w-0 opacity-0"
        />
        <span
          className="block h-full w-full bg-[var(--tone-ink)]"
          style={{
            maskImage: `url("${normalizedPath}")`,
            WebkitMaskImage: `url("${normalizedPath}")`,
            maskRepeat: "no-repeat",
            WebkitMaskRepeat: "no-repeat",
            maskPosition: "center",
            WebkitMaskPosition: "center",
            maskSize: "contain",
            WebkitMaskSize: "contain",
          }}
        />
      </span>
    );
  }

  if (mode === "color-img") {
    const frameClass =
      iconFrame === "light"
        ? "rounded-[var(--tone-radius-sm)] dark:bg-[var(--tone-ink)] dark:p-0.5"
        : iconFrame === "dark"
          ? "rounded-[var(--tone-radius-sm)] bg-[var(--tone-ink)] p-0.5 dark:bg-transparent dark:p-0"
          : "";

    return (
      <span
        aria-hidden="true"
        style={{ width: size, height: size }}
        className={toneCn(
          "inline-flex shrink-0 items-center justify-center overflow-hidden",
          frameClass,
          className,
        )}
      >
        <img
          src={normalizedPath}
          alt=""
          width={size}
          height={size}
          loading="lazy"
          decoding="async"
          onError={() => setFailedPath(normalizedPath)}
          className="h-full w-full object-contain select-none"
        />
      </span>
    );
  }

  // Built-in vector mark for Google Gemini when no external icon asset is bundled
  if (/gemini/i.test(name)) {
    return (
      <span
        aria-hidden="true"
        style={{ width: size, height: size }}
        className={toneCn("inline-flex shrink-0 items-center justify-center", className)}
      >
        <svg
          width={size}
          height={size}
          viewBox="0 0 24 24"
          fill="none"
          aria-hidden="true"
          className="h-full w-full"
        >
          <path
            d="M12 2.25C12.75 7.45 16.55 11.25 21.75 12C16.55 12.75 12.75 16.55 12 21.75C11.25 16.55 7.45 12.75 2.25 12C7.45 11.25 11.25 7.45 12 2.25Z"
            fill="var(--tone-ink)"
          />
        </svg>
      </span>
    );
  }

  return (
    <span
      aria-hidden="true"
      style={{ width: size, height: size }}
      className={toneCn(
        "inline-flex shrink-0 items-center justify-center rounded-[var(--tone-radius-sm)] bg-[var(--tone-bg-subtle)] text-[length:var(--tone-text-xs)] leading-none font-semibold text-[var(--tone-ink-secondary)] select-none",
        className,
      )}
    >
      {extractProviderInitial(name)}
    </span>
  );
}
