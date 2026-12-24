"use client";
/* @tone-ui-primitive */

import * as React from "react";
import { toneCn } from "@/lib/tone-cn";
import { formatToneNumber, type ToneLocale } from "@/lib/tone-format";
import { TONE_DURATIONS } from "@/lib/tone-motion";
import { useToneLocale, useToneMotionMode } from "@/lib/tone-runtime";

export interface ToneRollingNumberProps extends React.HTMLAttributes<HTMLSpanElement> {
  value: number | string;
  prefix?: string;
  suffix?: string;
  prefixClassName?: string;
  suffixClassName?: string;
  decimals?: number;
  asciiMinus?: boolean;
  locale?: ToneLocale;
  compact?: boolean;
  currency?: string;
  percent?: boolean;
  signDisplay?: "auto" | "always" | "exceptZero" | "never";
  /** Direction of digit enter/exit motion: retained for API compatibility. */
  trend?: "auto" | 1 | -1 | 0;
  /** @deprecated Kept for backwards compatibility. */
  stagger?: boolean;
  fallback?: string;
  className?: string;
}

interface FormattedNumberParts {
  sign: string;
  body: string;
}

function splitSignedNumericString(
  raw: string,
  asciiMinus: boolean,
  signDisplay: "auto" | "always" | "exceptZero" | "never",
): FormattedNumberParts {
  const minus = asciiMinus ? "-" : "\u2212";
  if (raw.startsWith("-") || raw.startsWith("\u2212")) {
    return {
      sign: signDisplay === "never" ? "" : minus,
      body: raw.slice(1),
    };
  }
  if (raw.startsWith("+")) {
    return {
      sign: signDisplay === "never" ? "" : "+",
      body: raw.slice(1),
    };
  }
  return { sign: "", body: raw };
}

/**
 * CSP-safe animated tabular number display using `formatToneNumber` with zero runtime
 * Shadow DOM `<style>` injection (strict `style-src 'self' 'nonce-...'` compliant).
 * Supports BCP-47 locale/compact/currency/percent formatting, typographic minus `−` (`\u2212`),
 * three-state motion parity (`normal`/`reduced`/`instant`), `forwardRef`, and `tabular-nums`.
 */
export const ToneRollingNumber = React.forwardRef<HTMLSpanElement, ToneRollingNumberProps>(
  function ToneRollingNumber(
    {
      value,
      prefix = "",
      suffix = "",
      prefixClassName = "",
      suffixClassName = "",
      decimals,
      asciiMinus = false,
      locale: localeProp,
      compact = false,
      currency,
      percent = false,
      signDisplay = "auto",
      trend: _trend = "auto",
      stagger: _stagger,
      fallback = "—",
      className = "",
      style,
      ...rest
    },
    ref,
  ) {
    const motionMode = useToneMotionMode();
    const isAnimated = motionMode === "normal";
    const locale = useToneLocale(localeProp);

    const [tweened, setTweened] = React.useState<{ target: number; value: number } | null>(null);
    const prevNumericRef = React.useRef<number | null>(
      typeof value === "number" && Number.isFinite(value) ? value : null,
    );

    React.useEffect(() => {
      if (typeof value !== "number" || !Number.isFinite(value)) {
        prevNumericRef.current = null;
        return;
      }
      const from = prevNumericRef.current;
      prevNumericRef.current = value;

      if (
        !isAnimated ||
        from === null ||
        from === value ||
        typeof window === "undefined" ||
        typeof window.requestAnimationFrame !== "function"
      ) {
        return;
      }

      const durationMs = Math.max(80, Math.round(TONE_DURATIONS.roll * 1000));
      const keepInteger =
        decimals === 0 ||
        (decimals === undefined && Number.isInteger(from) && Number.isInteger(value));
      let cancelled = false;
      let rafId = 0;
      const startTime = performance.now();

      const step = (now: number) => {
        if (cancelled) return;
        const elapsed = now - startTime;
        const progress = Math.min(1, elapsed / durationMs);
        if (progress >= 1) {
          setTweened(null);
          return;
        }
        const eased = 1 - (1 - progress) ** 3;
        const next = from + (value - from) * eased;
        setTweened({ target: value, value: keepInteger ? Math.round(next) : next });
        rafId = window.requestAnimationFrame(step);
      };

      rafId = window.requestAnimationFrame(step);
      return () => {
        cancelled = true;
        window.cancelAnimationFrame(rafId);
      };
    }, [value, isAnimated, decimals]);

    const displayValue =
      typeof value === "number" &&
      Number.isFinite(value) &&
      isAnimated &&
      tweened !== null &&
      tweened.target === value
        ? tweened.value
        : value;

    const finalFormatted = React.useMemo(() => {
      const rawNumeric =
        typeof value === "string"
          ? value
          : formatToneNumber(value, {
              locale,
              compact,
              decimals,
              currency,
              percent,
              asciiMinus,
              signDisplay,
              fallback,
            });
      const finalParts = splitSignedNumericString(rawNumeric, asciiMinus, signDisplay);
      return `${finalParts.sign}${prefix}${finalParts.body}${suffix}`;
    }, [
      value,
      prefix,
      suffix,
      locale,
      compact,
      decimals,
      currency,
      percent,
      asciiMinus,
      signDisplay,
      fallback,
    ]);

    const parts = React.useMemo<FormattedNumberParts>(() => {
      const rawNumeric =
        typeof displayValue === "string"
          ? displayValue
          : formatToneNumber(displayValue, {
              locale,
              compact,
              decimals,
              currency,
              percent,
              asciiMinus,
              signDisplay,
              fallback,
            });
      return splitSignedNumericString(rawNumeric, asciiMinus, signDisplay);
    }, [
      displayValue,
      locale,
      compact,
      decimals,
      currency,
      percent,
      asciiMinus,
      signDisplay,
      fallback,
    ]);

    return (
      <span
        ref={ref}
        data-slot="rolling-number"
        style={{ fontVariantNumeric: "tabular-nums", ...style }}
        className={toneCn("tone-tabular tabular-nums inline-flex items-baseline", className)}
        {...rest}
      >
        <span className="sr-only">{finalFormatted}</span>
        <span aria-hidden="true" className="inline-flex items-baseline">
          {parts.sign}
          {prefix && (
            <span className={toneCn("inline-block whitespace-pre", prefixClassName)}>{prefix}</span>
          )}
          {parts.body}
          {suffix && (
            <span className={toneCn("inline-block whitespace-pre", suffixClassName)}>{suffix}</span>
          )}
        </span>
      </span>
    );
  },
);

ToneRollingNumber.displayName = "ToneRollingNumber";

export const RollingNumber = ToneRollingNumber;
