import type { CSSProperties, ReactNode } from "react";

import type { HostSDKFacade } from "../plugin-host-facade.ts";

/**
 * Stable ESM importmap bridge (`@fdbase/tone-ui` -> `/assets/tone-ui-bridge.js`)
 * providing lightweight Tone UI v1.3 semantic design tokens and zero-dependency
 * React primitives bound to the host's CSS custom properties and React runtime.
 */
export const TONE_UI_BRIDGE_VERSION = "1.3.0" as const;
export const TONE_SYSTEM_ID = "TN-BRAND-111" as const;
export const TONE_ICON_STROKE = 1.5 as const;

const HOST_SDK_GLOBAL_KEY = "__FDBASE_HOST_SDK__" as const;

type GlobalWithHostSDK = typeof globalThis & {
  [HOST_SDK_GLOBAL_KEY]?: HostSDKFacade;
};

export const TONE_TOKENS = Object.freeze({
  bg: "var(--tone-bg)",
  bgSurface: "var(--tone-bg-surface)",
  bgSubtle: "var(--tone-bg-subtle)",
  bgHover: "var(--tone-bg-hover)",
  bgSelected: "var(--tone-bg-selected)",
  border: "var(--tone-border)",
  borderSubtle: "var(--tone-border-subtle)",
  borderStrong: "var(--tone-border-strong)",
  ink: "var(--tone-ink)",
  inkSecondary: "var(--tone-ink-secondary)",
  inkMuted: "var(--tone-ink-muted)",
  inkFaint: "var(--tone-ink-faint)",
  inkOnAccent: "var(--tone-ink-on-accent)",
  primary: "var(--tone-primary)",
  accent: "var(--tone-accent)",
  accentSolid: "var(--tone-accent-solid)",
  success: "var(--tone-success)",
  successSoft: "var(--tone-success-soft)",
  successInk: "var(--tone-success-ink)",
  warning: "var(--tone-warning)",
  warningSoft: "var(--tone-warning-soft)",
  warningInk: "var(--tone-warning-ink)",
  danger: "var(--tone-danger)",
  dangerSoft: "var(--tone-danger-soft)",
  dangerInk: "var(--tone-danger-ink)",
  info: "var(--tone-info)",
  infoSoft: "var(--tone-info-soft)",
  infoInk: "var(--tone-info-ink)",
  radiusSm: "var(--tone-radius-sm)",
  radiusMd: "var(--tone-radius-md)",
  radiusLg: "var(--tone-radius-lg)",
  radiusPill: "var(--tone-radius-pill)",
  durMicro: "var(--tone-dur-micro)",
  easeOut: "var(--tone-ease-out)",
} as const);

export type ToneTokenKey = keyof typeof TONE_TOKENS;

export function toneCn(...parts: ReadonlyArray<string | false | null | undefined>): string {
  return parts
    .filter((part): part is string => typeof part === "string" && part.length > 0)
    .join(" ");
}

export function readToneToken(tokenName: string): string {
  const sdk = (globalThis as GlobalWithHostSDK)[HOST_SDK_GLOBAL_KEY];
  if (sdk?.toneTokens?.readCssVar) {
    return sdk.toneTokens.readCssVar(tokenName);
  }
  const normalized = tokenName.trim();
  if (!normalized.startsWith("--tone-")) {
    return "";
  }
  if (typeof window === "undefined" || typeof document === "undefined") {
    return "";
  }
  const root = document.documentElement;
  if (!root || typeof window.getComputedStyle !== "function") {
    return "";
  }
  return window.getComputedStyle(root).getPropertyValue(normalized).trim();
}

export function resolveToneThemeMode(): "light" | "dark" {
  const sdk = (globalThis as GlobalWithHostSDK)[HOST_SDK_GLOBAL_KEY];
  if (sdk?.toneTokens?.resolveThemeMode) {
    return sdk.toneTokens.resolveThemeMode();
  }
  if (typeof document === "undefined") {
    return "light";
  }
  const root = document.documentElement;
  if (root && (root.classList.contains("dark") || root.dataset.theme === "dark")) {
    return "dark";
  }
  return "light";
}

function hostCreateElement() {
  const sdk = (globalThis as GlobalWithHostSDK)[HOST_SDK_GLOBAL_KEY];
  if (!sdk?.react?.createElement) {
    throw new Error(
      `[FDBase Tone UI Bridge] Host React runtime (${HOST_SDK_GLOBAL_KEY}) is not installed.`,
    );
  }
  return sdk.react.createElement;
}

export type BridgeToneSemantic = "neutral" | "info" | "success" | "warning" | "destructive";

const BADGE_TONE_STYLES: Readonly<Record<BridgeToneSemantic, CSSProperties>> = Object.freeze({
  neutral: {
    backgroundColor: TONE_TOKENS.bgSubtle,
    color: TONE_TOKENS.inkSecondary,
    borderColor: TONE_TOKENS.border,
  },
  info: {
    backgroundColor: TONE_TOKENS.infoSoft,
    color: TONE_TOKENS.infoInk,
    borderColor: TONE_TOKENS.borderSubtle,
  },
  success: {
    backgroundColor: TONE_TOKENS.successSoft,
    color: TONE_TOKENS.successInk,
    borderColor: TONE_TOKENS.borderSubtle,
  },
  warning: {
    backgroundColor: TONE_TOKENS.warningSoft,
    color: TONE_TOKENS.warningInk,
    borderColor: TONE_TOKENS.borderSubtle,
  },
  destructive: {
    backgroundColor: TONE_TOKENS.dangerSoft,
    color: TONE_TOKENS.dangerInk,
    borderColor: TONE_TOKENS.borderSubtle,
  },
});

export interface BridgeToneBadgeProps {
  tone?: BridgeToneSemantic;
  className?: string;
  style?: CSSProperties;
  children?: ReactNode;
}

export function ToneBadge({ tone = "neutral", className, style, children }: BridgeToneBadgeProps) {
  const h = hostCreateElement();
  const baseStyle: CSSProperties = {
    display: "inline-flex",
    alignItems: "center",
    gap: "4px",
    padding: "2px 8px",
    borderRadius: TONE_TOKENS.radiusPill,
    borderWidth: "1px",
    borderStyle: "solid",
    fontSize: "12px",
    fontWeight: 500,
    lineHeight: 1.4,
    ...BADGE_TONE_STYLES[tone],
    ...style,
  };
  return h(
    "span",
    { className: toneCn("tone-badge-bridge", className), style: baseStyle },
    children,
  );
}

export interface BridgeToneCardProps {
  className?: string;
  style?: CSSProperties;
  children?: ReactNode;
}

export function ToneCard({ className, style, children }: BridgeToneCardProps) {
  const h = hostCreateElement();
  const baseStyle: CSSProperties = {
    backgroundColor: TONE_TOKENS.bgSurface,
    color: TONE_TOKENS.ink,
    border: `1px solid ${TONE_TOKENS.border}`,
    borderRadius: TONE_TOKENS.radiusLg,
    padding: "12px",
    ...style,
  };
  return h("div", { className: toneCn("tone-card-bridge", className), style: baseStyle }, children);
}

export interface BridgeToneButtonProps {
  variant?: "primary" | "secondary" | "ghost";
  disabled?: boolean;
  type?: "button" | "submit" | "reset";
  onClick?: () => void;
  className?: string;
  style?: CSSProperties;
  "aria-label"?: string;
  children?: ReactNode;
}

export function ToneButton({
  variant = "secondary",
  disabled = false,
  type = "button",
  onClick,
  className,
  style,
  "aria-label": ariaLabel,
  children,
}: BridgeToneButtonProps) {
  const h = hostCreateElement();
  const variantStyle: CSSProperties =
    variant === "primary"
      ? {
          backgroundColor: TONE_TOKENS.accentSolid,
          color: TONE_TOKENS.inkOnAccent,
          border: `1px solid ${TONE_TOKENS.accentSolid}`,
        }
      : variant === "ghost"
        ? {
            backgroundColor: "transparent",
            color: TONE_TOKENS.inkSecondary,
            border: "1px solid transparent",
          }
        : {
            backgroundColor: TONE_TOKENS.bgSurface,
            color: TONE_TOKENS.ink,
            border: `1px solid ${TONE_TOKENS.border}`,
          };

  const baseStyle: CSSProperties = {
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    gap: "6px",
    padding: "6px 12px",
    borderRadius: TONE_TOKENS.radiusMd,
    fontSize: "13px",
    fontWeight: 500,
    cursor: disabled ? "not-allowed" : "pointer",
    opacity: disabled ? 0.55 : 1,
    ...variantStyle,
    ...style,
  };

  return h(
    "button",
    {
      type,
      disabled,
      onClick,
      "aria-label": ariaLabel,
      className: toneCn("tone-focus tone-button-bridge", className),
      style: baseStyle,
    },
    children,
  );
}

export interface BridgeToneAlertProps {
  tone?: BridgeToneSemantic;
  title?: string;
  className?: string;
  style?: CSSProperties;
  children?: ReactNode;
}

export function ToneAlert({
  tone = "info",
  title,
  className,
  style,
  children,
}: BridgeToneAlertProps) {
  const h = hostCreateElement();
  const baseStyle: CSSProperties = {
    borderRadius: TONE_TOKENS.radiusMd,
    borderWidth: "1px",
    borderStyle: "solid",
    padding: "10px 12px",
    fontSize: "13px",
    lineHeight: 1.5,
    ...BADGE_TONE_STYLES[tone],
    ...style,
  };
  return h(
    "div",
    { role: "alert", className: toneCn("tone-alert-bridge", className), style: baseStyle },
    title
      ? h("div", { style: { fontWeight: 600, marginBottom: children ? "4px" : 0 } }, title)
      : null,
    children,
  );
}

export default Object.freeze({
  TONE_UI_BRIDGE_VERSION,
  TONE_SYSTEM_ID,
  TONE_ICON_STROKE,
  TONE_TOKENS,
  toneCn,
  readToneToken,
  resolveToneThemeMode,
  ToneBadge,
  ToneCard,
  ToneButton,
  ToneAlert,
});
