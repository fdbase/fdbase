"use client";
/* @tone-ui-primitive */
import { Avatar as BaseAvatar } from "@base-ui/react/avatar";
import * as React from "react";
import { toneCn } from "@/lib/tone-cn";
import type { ToneLocale } from "@/lib/tone-format";
import { useToneLocale } from "@/lib/tone-runtime";

interface ToneAvatarOrbPalette {
  hue: string;
  accent: string;
}

const TONE_AVATAR_ORBS: readonly ToneAvatarOrbPalette[] = [
  // 0 · Graphite Stone (中性石墨)
  { hue: "var(--tone-ink-secondary)", accent: "var(--tone-ink-faint)" },
  // 1 · Cobalt Studio (功能钴蓝)
  { hue: "var(--tone-info)", accent: "var(--tone-info-border)" },
  // 2 · Glacier Pine (青松石)
  { hue: "var(--tone-success)", accent: "var(--tone-success-border)" },
  // 3 · Indigo Ink (暮靛蓝)
  { hue: "var(--tone-ai)", accent: "var(--tone-ai-border)" },
  // 4 · Vermilion Accent (朱砂红)
  { hue: "var(--tone-accent)", accent: "var(--tone-accent-border)" },
  // 5 · Warm Ochre (暖砂珀)
  { hue: "var(--tone-warning-ink)", accent: "var(--tone-warning)" },
  // 6 · Claret Dust (绛灰粉)
  { hue: "var(--tone-danger)", accent: "var(--tone-danger-border)" },
  // 7 · Slate Mist (岩灰蓝)
  { hue: "var(--tone-chart-2)", accent: "var(--tone-chart-3)" },
] as const;

const TONE_AVATAR_STATUS_LABELS: Record<
  string,
  Record<"online" | "busy" | "away" | "offline", string>
> = {
  en: {
    online: "Online",
    busy: "Busy",
    away: "Away",
    offline: "Offline",
  },
  zh: {
    online: "在线",
    busy: "忙碌",
    away: "离开",
    offline: "离线",
  },
  ja: {
    online: "オンライン",
    busy: "取り込み中",
    away: "離席中",
    offline: "オフライン",
  },
  "zh-tw": {
    online: "線上",
    busy: "忙碌",
    away: "離開",
    offline: "離線",
  },
  ko: {
    online: "온라인",
    busy: "바쁨",
    away: "자리 비움",
    offline: "오프라인",
  },
  fr: {
    online: "En ligne",
    busy: "Occupé",
    away: "Absent",
    offline: "Hors ligne",
  },
  de: {
    online: "Online",
    busy: "Beschäftigt",
    away: "Abwesend",
    offline: "Offline",
  },
  es: {
    online: "En línea",
    busy: "Ocupado",
    away: "Ausente",
    offline: "Desconectado",
  },
  pt: {
    online: "Online",
    busy: "Ocupado",
    away: "Ausente",
    offline: "Offline",
  },
  ar: {
    online: "متصل",
    busy: "مشغول",
    away: "غير متواجد",
    offline: "غير متصل",
  },
};

function hashToneAvatarSeed(input: string): number {
  let h = 2166136261;
  for (let i = 0; i < input.length; i += 1) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function resolveToneAvatarPalette(seed: string): {
  palette: ToneAvatarOrbPalette;
  cx1: number;
  cy1: number;
  cx2: number;
  cy2: number;
} {
  const h = hashToneAvatarSeed(seed || "tone");
  const mix = Math.imul(h ^ (h >>> 16), 2246822507) >>> 0;
  return {
    palette: TONE_AVATAR_ORBS[h % TONE_AVATAR_ORBS.length]!,
    cx1: 22 + (mix % 18),
    cy1: 20 + ((mix >>> 5) % 18),
    cx2: 68 + ((mix >>> 10) % 16),
    cy2: 66 + ((mix >>> 15) % 18),
  };
}

function extractToneAvatarInitials(name: string, compact: boolean): string {
  const trimmed = name.trim();
  if (!trimmed) return "";

  if (/[\u4e00-\u9fff]/.test(trimmed)) {
    const clean = trimmed.replace(/\s+/g, "");
    if (compact) return clean.slice(-1);
    return clean.length >= 3 ? clean.slice(-2) : clean;
  }

  const parts = trimmed.split(/[\s._-]+/).filter(Boolean);
  if (compact) {
    return (parts[0]?.[0] ?? trimmed[0] ?? "").toUpperCase();
  }
  if (parts.length >= 2) {
    return `${parts[0]![0] ?? ""}${parts[parts.length - 1]![0] ?? ""}`.toUpperCase();
  }

  const single = parts[0] ?? trimmed;
  const camelCaps = single.match(/[A-Z]/g);
  if (camelCaps && camelCaps.length >= 2) {
    return `${camelCaps[0]}${camelCaps[1]}`;
  }
  return single.slice(0, 2).toUpperCase();
}

function ToneAvatarAmbientDisc({ seed }: { seed: string }) {
  const rawId = React.useId();
  const uid = React.useMemo(() => `tone-orb-${rawId.replace(/[^a-zA-Z0-9_-]/g, "")}`, [rawId]);
  const { palette, cx1, cy1, cx2, cy2 } = React.useMemo(
    () => resolveToneAvatarPalette(seed),
    [seed],
  );

  return (
    <svg viewBox="0 0 64 64" aria-hidden="true" className="pointer-events-none block h-full w-full">
      <defs>
        <radialGradient id={`${uid}-a`} cx={`${cx1}%`} cy={`${cy1}%`} r="72%">
          <stop offset="0%" stopColor={palette.accent} stopOpacity="0.42" />
          <stop offset="62%" stopColor={palette.hue} stopOpacity="0.14" />
          <stop offset="100%" stopColor={palette.hue} stopOpacity="0" />
        </radialGradient>
        <radialGradient id={`${uid}-b`} cx={`${cx2}%`} cy={`${cy2}%`} r="68%">
          <stop offset="0%" stopColor={palette.hue} stopOpacity="0.34" />
          <stop offset="100%" stopColor={palette.hue} stopOpacity="0" />
        </radialGradient>
      </defs>
      <circle cx="32" cy="32" r="32" fill={`url(#${uid}-a)`} />
      <circle cx="32" cy="32" r="32" fill={`url(#${uid}-b)`} />
      <circle
        cx="32"
        cy="32"
        r="19"
        fill="none"
        stroke={palette.hue}
        strokeOpacity="0.22"
        strokeWidth="1"
      />
      <circle
        cx={Math.round(cx1 * 0.64)}
        cy={Math.round(cy1 * 0.64)}
        r="2.2"
        fill={palette.hue}
        fillOpacity="0.55"
      />
    </svg>
  );
}

export type ToneAvatarShape = "circle" | "squircle";

export function ToneAvatar({
  ref,
  name,
  src,
  seed,
  size = "md",
  shape = "circle",
  status,
  statusLabel,
  locale: localeProp,
  showInitials = true,
  compactInitials,
  className = "",
  ...rest
}: Omit<React.HTMLAttributes<HTMLSpanElement>, "children"> & {
  ref?: React.Ref<HTMLSpanElement>;
  name: string;
  src?: string;
  seed?: string;
  size?: "xs" | "sm" | "md" | "lg" | "xl";
  shape?: ToneAvatarShape;
  status?: "online" | "busy" | "away" | "offline";
  /** Accessible screen-reader text for the status indicator */
  statusLabel?: string;
  locale?: ToneLocale;
  showInitials?: boolean;
  compactInitials?: boolean;
  className?: string;
}) {
  const resolvedLocale = useToneLocale(localeProp);
  const sizeConfig = {
    xs: {
      box: "h-6 w-6",
      text: "text-[length:var(--tone-text-xs)]",
      dot: shape === "squircle" ? "h-1.5 w-1.5 -bottom-0.5 -end-0.5" : "h-1.5 w-1.5 bottom-0 end-0",
      squircle: "rounded-[var(--tone-radius-sm)]",
    },
    sm: {
      box: "h-7 w-7",
      text: "text-[length:var(--tone-text-xs)]",
      dot: shape === "squircle" ? "h-2 w-2 -bottom-0.5 -end-0.5" : "h-2 w-2 bottom-0 end-0",
      squircle: "rounded-[var(--tone-radius-md)]",
    },
    md: {
      box: "h-8 w-8",
      text: "text-[length:var(--tone-text-sm)]",
      dot: shape === "squircle" ? "h-2 w-2 -bottom-0.5 -end-0.5" : "h-2 w-2 bottom-0 end-0",
      squircle: "rounded-[var(--tone-radius-md)]",
    },
    lg: {
      box: "h-10 w-10",
      text: "text-[length:var(--tone-text-caption)]",
      dot:
        shape === "squircle"
          ? "h-2.5 w-2.5 -bottom-0.5 -end-0.5"
          : "h-2.5 w-2.5 bottom-[1px] end-[1px]",
      squircle: "rounded-[var(--tone-radius-lg)]",
    },
    xl: {
      box: "h-12 w-12",
      text: "text-[length:var(--tone-text-base)]",
      dot: shape === "squircle" ? "h-3 w-3 -bottom-0.5 -end-0.5" : "h-3 w-3 bottom-0.5 end-0.5",
      squircle: "rounded-[var(--tone-radius-xl)]",
    },
  }[size];

  const radiusClass = shape === "squircle" ? sizeConfig.squircle : "rounded-full";

  const isCompact = compactInitials ?? (size === "xs" || size === "sm");
  const initials = React.useMemo(
    () => (showInitials ? extractToneAvatarInitials(name, isCompact) : ""),
    [name, showInitials, isCompact],
  );

  const resolvedSeed = (seed ?? name).trim().toLowerCase();
  const { palette } = React.useMemo(() => resolveToneAvatarPalette(resolvedSeed), [resolvedSeed]);

  const statusColor = status
    ? {
        online: "var(--tone-success)",
        busy: "var(--tone-danger)",
        away: "var(--tone-warning)",
        offline: "var(--tone-ink-faint)",
      }[status]
    : null;

  return (
    <span ref={ref} className={toneCn("relative inline-flex shrink-0", className)} {...rest}>
      <BaseAvatar.Root
        data-tone-avatar="true"
        data-shape={shape}
        className={`relative inline-flex items-center justify-center overflow-hidden ${radiusClass} select-none ${sizeConfig.box}`}
      >
        {src && (
          <BaseAvatar.Image
            src={src}
            alt={name}
            className={`${radiusClass} h-full w-full border border-[var(--tone-border)] object-cover transition-opacity duration-[var(--tone-dur-micro)]`}
          />
        )}
        <BaseAvatar.Fallback
          role="img"
          aria-label={name}
          style={{
            backgroundColor: initials
              ? `color-mix(in srgb, ${palette.hue} 8%, var(--tone-bg-subtle))`
              : `color-mix(in srgb, ${palette.hue} 10%, var(--tone-bg-subtle))`,
            borderColor: `color-mix(in srgb, ${palette.hue} 16%, var(--tone-border))`,
          }}
          className={`relative inline-flex h-full w-full items-center justify-center overflow-hidden ${radiusClass} border select-none`}
        >
          {!initials && <ToneAvatarAmbientDisc seed={resolvedSeed} />}
          {initials && (
            <span
              style={{
                fontFamily: "var(--tone-font-sans)",
                color: `color-mix(in srgb, ${palette.hue} 42%, var(--tone-ink))`,
              }}
              className={`pointer-events-none relative flex items-center justify-center leading-none font-medium ${sizeConfig.text}`}
            >
              {initials}
            </span>
          )}
        </BaseAvatar.Fallback>
      </BaseAvatar.Root>
      {statusColor && status && (
        <>
          <span
            aria-hidden="true"
            style={{ backgroundColor: statusColor }}
            className={`absolute rounded-full ring-[1.5px] ring-[var(--tone-bg-surface)] ${sizeConfig.dot}`}
          />
          <span className="sr-only">
            {statusLabel ??
              (
                TONE_AVATAR_STATUS_LABELS[resolvedLocale.trim().toLowerCase()] ??
                TONE_AVATAR_STATUS_LABELS[
                  resolvedLocale.trim().toLowerCase().split(/[-_]/)[0] ?? ""
                ] ??
                TONE_AVATAR_STATUS_LABELS.en!
              )[status]}
          </span>
        </>
      )}
    </span>
  );
}

export function ToneAvatarGroup({
  ref,
  items,
  max = 4,
  size = "sm",
  shape = "circle",
  showInitials = true,
  className = "",
  ...rest
}: Omit<React.HTMLAttributes<HTMLDivElement>, "children"> & {
  ref?: React.Ref<HTMLDivElement>;
  items: ReadonlyArray<{ name: string; src?: string; seed?: string; showInitials?: boolean }>;
  max?: number;
  size?: "xs" | "sm" | "md" | "lg";
  shape?: ToneAvatarShape;
  showInitials?: boolean;
  className?: string;
}) {
  const shown = items.slice(0, max);
  const extra = items.length - shown.length;
  const sizeClass = {
    xs: "h-6 w-6 text-[length:var(--tone-text-xs)]",
    sm: "h-7 w-7 text-[length:var(--tone-text-xs)]",
    md: "h-8 w-8 text-[length:var(--tone-text-sm)]",
    lg: "h-10 w-10 text-[length:var(--tone-text-caption)]",
  }[size];
  const radiusClass =
    shape === "squircle"
      ? size === "xs"
        ? "rounded-[var(--tone-radius-sm)]"
        : size === "lg"
          ? "rounded-[var(--tone-radius-lg)]"
          : "rounded-[var(--tone-radius-md)]"
      : "rounded-full";

  return (
    <div
      ref={ref}
      className={toneCn("inline-flex items-center [&>*+*]:-ms-1.5", className)}
      {...rest}
    >
      {shown.map((item, idx) => (
        <ToneAvatar
          key={`${item.name}-${idx}`}
          name={item.name}
          src={item.src}
          seed={item.seed}
          size={size}
          shape={shape}
          compactInitials
          showInitials={item.showInitials ?? showInitials}
          className={`${radiusClass} ring-2 ring-[var(--tone-bg-surface)] transition-transform duration-[var(--tone-dur-micro)] hover:z-10 motion-safe:hover:-translate-y-0.5`}
        />
      ))}
      {extra > 0 && (
        <span
          data-tone-avatar="true"
          data-shape={shape}
          className={`tone-tabular inline-flex items-center justify-center ${radiusClass} border border-[var(--tone-border)] bg-[var(--tone-bg-muted)] font-medium text-[var(--tone-ink-secondary)] ring-2 ring-[var(--tone-bg-surface)] ${sizeClass}`}
        >
          +{extra}
        </span>
      )}
    </div>
  );
}
