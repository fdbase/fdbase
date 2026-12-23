export interface ToneSafeHrefOptions {
  /** Restrict downloads to `http:`, `https:`, `blob:`, or safe relative paths. */
  forDownload?: boolean;
}

/**
 * Validates and sanitizes an untrusted URL for safe link navigation or download:
 * - Strips ASCII control characters (`0x00–0x1F`, `0x7F`) before protocol inspection
 * - Blocks protocol-relative (`//evil.com`) and backslash-relative (`/\evil.com`) open redirects
 * - Allows safe relative paths (`#`, `?`, `./`, `../`, `/...`) and whitelisted protocols only
 */
export function sanitizeToneSafeHref(
  raw?: string | null,
  options?: ToneSafeHrefOptions,
): string | undefined {
  if (!raw) return undefined;
  let cleaned = "";
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code >= 0x20 && code !== 0x7f) cleaned += raw[i];
  }
  cleaned = cleaned.trim();
  if (!cleaned) return undefined;

  if (
    cleaned.startsWith("#") ||
    cleaned.startsWith("?") ||
    cleaned.startsWith("./") ||
    cleaned.startsWith("../") ||
    (cleaned.startsWith("/") && !cleaned.startsWith("//") && !cleaned.startsWith("/\\"))
  ) {
    return cleaned;
  }

  try {
    const parsed = new URL(cleaned);
    if (options?.forDownload) {
      if (
        parsed.protocol === "http:" ||
        parsed.protocol === "https:" ||
        parsed.protocol === "blob:"
      ) {
        return cleaned;
      }
      return undefined;
    }
    if (
      parsed.protocol === "http:" ||
      parsed.protocol === "https:" ||
      parsed.protocol === "mailto:" ||
      parsed.protocol === "tel:"
    ) {
      return cleaned;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

/**
 * Circular-reference & BigInt-safe JSON serializer for data grids, inspectors, and AI traces.
 */
export function safeToneJsonStringify(
  value: unknown,
  options?: { space?: number; maxChars?: number },
): string {
  const seen = new WeakSet();
  const space = options?.space;
  const maxChars = options?.maxChars;
  try {
    const result = JSON.stringify(
      value,
      (_key, val) => {
        if (typeof val === "bigint") return `${val.toString()}n`;
        if (typeof val === "object" && val !== null) {
          if (seen.has(val)) return "[Circular]";
          seen.add(val);
        }
        return val;
      },
      space,
    );
    if (result === undefined) return "";
    if (maxChars !== undefined && result.length > maxChars) {
      return `${result.slice(0, maxChars)}\n… (truncated)`;
    }
    return result;
  } catch {
    return String(value);
  }
}

export type ToneLocale = "zh" | "en" | "ja" | (string & {});

const TONE_RTL_PREFIXES = new Set(["ar", "he", "iw", "fa", "ur", "ps", "sd", "ug", "yi"]);

export function resolveToneLocaleDirection(locale?: ToneLocale | null): "ltr" | "rtl" {
  if (!locale) return "ltr";
  const base = locale.trim().toLowerCase().split(/[-_]/)[0] ?? "";
  return TONE_RTL_PREFIXES.has(base) ? "rtl" : "ltr";
}

function resolveToneFormatIntlLocale(locale: ToneLocale): string {
  const normalized = locale.trim().toLowerCase();
  if (normalized === "zh" || normalized === "zh-cn" || normalized === "zh-hans") return "zh-CN";
  if (normalized === "zh-tw" || normalized === "zh-hant" || normalized === "zh-hk") return "zh-TW";
  if (normalized === "en") return "en-US";
  if (normalized === "ja" || normalized === "jp") return "ja-JP";
  if (normalized === "ko") return "ko-KR";
  if (normalized === "fr") return "fr-FR";
  if (normalized === "de") return "de-DE";
  if (normalized === "es") return "es-ES";
  if (normalized === "pt") return "pt-BR";
  if (normalized === "ar") return "ar-SA";
  return locale.trim() || "en-US";
}

function resolveToneCompactTiers(
  locale: ToneLocale,
): ReadonlyArray<{ threshold: number; suffix: string }> {
  const normalized = locale.trim().toLowerCase();
  if (normalized === "zh" || normalized === "zh-cn" || normalized === "zh-hans") {
    return [
      { threshold: 1, suffix: "" },
      { threshold: 1e4, suffix: "万" },
      { threshold: 1e8, suffix: "亿" },
      { threshold: 1e12, suffix: "万亿" },
    ];
  }
  if (normalized === "zh-tw" || normalized === "zh-hant" || normalized === "zh-hk") {
    return [
      { threshold: 1, suffix: "" },
      { threshold: 1e4, suffix: "萬" },
      { threshold: 1e8, suffix: "億" },
      { threshold: 1e12, suffix: "兆" },
    ];
  }
  if (normalized === "ja" || normalized === "ja-jp" || normalized === "jp") {
    return [
      { threshold: 1, suffix: "" },
      { threshold: 1e4, suffix: "万" },
      { threshold: 1e8, suffix: "億" },
      { threshold: 1e12, suffix: "兆" },
    ];
  }
  if (normalized === "ko" || normalized === "ko-kr") {
    return [
      { threshold: 1, suffix: "" },
      { threshold: 1e4, suffix: "만" },
      { threshold: 1e8, suffix: "억" },
      { threshold: 1e12, suffix: "조" },
    ];
  }
  return [
    { threshold: 1, suffix: "" },
    { threshold: 1e3, suffix: "K" },
    { threshold: 1e6, suffix: "M" },
    { threshold: 1e9, suffix: "B" },
    { threshold: 1e12, suffix: "T" },
  ];
}

export interface ToneNumberFormatOptions {
  locale?: ToneLocale;
  compact?: boolean;
  decimals?: number;
  currency?: string;
  percent?: boolean;
  fallback?: string;
  asciiMinus?: boolean;
  signDisplay?: "auto" | "always" | "exceptZero" | "never";
}

function resolveCurrencySymbol(intlLocale: string, currency: string): string {
  const holder = resolveCurrencySymbol as typeof resolveCurrencySymbol & {
    _cache?: Map<string, string>;
  };
  const cache = (holder._cache ??= new Map<string, string>());
  const cacheKey = `${intlLocale}|${currency}`;
  const cached = cache.get(cacheKey);
  if (cached !== undefined) return cached;

  let symbol: string;
  try {
    let nf: Intl.NumberFormat;
    try {
      nf = new Intl.NumberFormat(intlLocale, {
        style: "currency",
        currency,
        currencyDisplay: "narrowSymbol",
      });
    } catch {
      nf = new Intl.NumberFormat("en-US", {
        style: "currency",
        currency,
        currencyDisplay: "narrowSymbol",
      });
    }
    const part = nf.formatToParts(0).find((p) => p.type === "currency");
    symbol = part?.value ?? currency;
  } catch {
    symbol = `${currency} `;
  }
  if (cache.size >= 64) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(cacheKey, symbol);
  return symbol;
}

/**
 * Precision tabular number formatter:
 * - Cached `Intl.NumberFormat` instances for high-frequency grids & charts
 * - Emits true typographic minus `−` (`\u2212`) by default (opt into ASCII `-` via `asciiMinus: true`)
 * - Deterministic localized compact notation (`万`/`亿`/`万亿` in zh, `K`/`M`/`B`/`T` in en) with rounding carry-over
 * - Optional `signDisplay` (`"auto" | "always" | "exceptZero" | "never"`)
 * - Safe em-dash `—` fallback for `null`, `undefined`, `NaN`, or `±Infinity`
 */
export function formatToneNumber(
  value: number | null | undefined,
  options?: ToneNumberFormatOptions,
): string {
  const fallback = options?.fallback ?? "—";
  if (
    value === null ||
    value === undefined ||
    typeof value !== "number" ||
    !Number.isFinite(value)
  ) {
    return fallback;
  }

  const holder = formatToneNumber as typeof formatToneNumber & {
    _nf?: Map<string, Intl.NumberFormat>;
  };
  const nfCache = (holder._nf ??= new Map<string, Intl.NumberFormat>());
  const getFormatter = (intlLocale: string, opts: Intl.NumberFormatOptions): Intl.NumberFormat => {
    const key = `${intlLocale}|${opts.style ?? "decimal"}|${opts.currency ?? ""}|${opts.currencyDisplay ?? ""}|${opts.minimumFractionDigits ?? ""}|${opts.maximumFractionDigits ?? ""}`;
    const hit = nfCache.get(key);
    if (hit) return hit;
    let fmt: Intl.NumberFormat;
    try {
      fmt = new Intl.NumberFormat(intlLocale, opts);
    } catch {
      fmt = new Intl.NumberFormat("en-US", opts);
    }
    if (nfCache.size >= 128) {
      const oldest = nfCache.keys().next().value;
      if (oldest !== undefined) nfCache.delete(oldest);
    }
    nfCache.set(key, fmt);
    return fmt;
  };

  const locale = options?.locale ?? "zh";
  const intlLocale = resolveToneFormatIntlLocale(locale);
  const isNegative = value < 0;
  const abs = Math.abs(value);
  const minus = options?.asciiMinus ? "-" : "\u2212";
  const decimals =
    options?.decimals !== undefined && Number.isFinite(options.decimals)
      ? Math.max(0, Math.min(20, Math.trunc(options.decimals)))
      : undefined;
  const signDisplay = options?.signDisplay ?? "auto";

  let formatted: string;
  let isNonZero = false;

  if (options?.percent) {
    const pctOpts: Intl.NumberFormatOptions =
      decimals !== undefined
        ? { style: "percent", minimumFractionDigits: decimals, maximumFractionDigits: decimals }
        : { style: "percent", maximumFractionDigits: 2 };
    const formatter = getFormatter(intlLocale, pctOpts);
    formatted = formatter.format(abs);
    isNonZero = formatted !== formatter.format(0);
  } else if (options?.compact) {
    const tiers = resolveToneCompactTiers(locale);

    let tierIdx = 0;
    for (let i = tiers.length - 1; i > 0; i -= 1) {
      if (abs >= tiers[i]!.threshold) {
        tierIdx = i;
        break;
      }
    }

    // Carry over rounding boundaries (e.g. 999.96 -> 1K, 9999.9 -> 1万, 999,990 -> 1M)
    let scaled = abs / tiers[tierIdx]!.threshold;
    let maxFrac =
      decimals !== undefined ? decimals : tiers[tierIdx]!.suffix ? (scaled >= 100 ? 0 : 1) : 2;

    while (tierIdx < tiers.length - 1) {
      const nextRatio = tiers[tierIdx + 1]!.threshold / tiers[tierIdx]!.threshold;
      const factor = 10 ** maxFrac;
      const rounded = Math.round((scaled + Number.EPSILON) * factor) / factor;
      if (rounded >= nextRatio) {
        tierIdx += 1;
        scaled = abs / tiers[tierIdx]!.threshold;
        maxFrac = decimals !== undefined ? decimals : scaled >= 100 ? 0 : 1;
      } else {
        break;
      }
    }

    const suffix = tiers[tierIdx]!.suffix;
    const numOpts: Intl.NumberFormatOptions =
      decimals !== undefined
        ? { minimumFractionDigits: decimals, maximumFractionDigits: decimals }
        : { maximumFractionDigits: maxFrac };
    const formatter = getFormatter(intlLocale, numOpts);
    const numPart = formatter.format(scaled);
    isNonZero = tierIdx > 0 || numPart !== formatter.format(0);
    const body = `${numPart}${suffix}`;
    formatted = options.currency
      ? `${resolveCurrencySymbol(intlLocale, options.currency)}${body}`
      : body;
  } else if (options?.currency) {
    try {
      const curOpts: Intl.NumberFormatOptions = {
        style: "currency",
        currency: options.currency,
        currencyDisplay: "narrowSymbol",
        ...(decimals !== undefined
          ? { minimumFractionDigits: decimals, maximumFractionDigits: decimals }
          : {}),
      };
      const formatter = getFormatter(intlLocale, curOpts);
      formatted = formatter.format(abs);
      isNonZero = formatted !== formatter.format(0);
    } catch {
      const numOpts: Intl.NumberFormatOptions =
        decimals !== undefined
          ? { minimumFractionDigits: decimals, maximumFractionDigits: decimals }
          : { maximumFractionDigits: 2 };
      const formatter = getFormatter(intlLocale, numOpts);
      const numPart = formatter.format(abs);
      isNonZero = numPart !== formatter.format(0);
      formatted = `${options.currency} ${numPart}`;
    }
  } else {
    const numOpts: Intl.NumberFormatOptions =
      decimals !== undefined
        ? { minimumFractionDigits: decimals, maximumFractionDigits: decimals }
        : { maximumFractionDigits: 3 };
    const formatter = getFormatter(intlLocale, numOpts);
    formatted = formatter.format(abs);
    isNonZero = formatted !== formatter.format(0);
  }

  if (signDisplay === "never") return formatted;
  if (isNegative && isNonZero) return `${minus}${formatted}`;
  if (!isNegative && (signDisplay === "always" || (signDisplay === "exceptZero" && isNonZero))) {
    return `+${formatted}`;
  }
  return formatted;
}

export type ToneSoundKind = "tick" | "toggle-on" | "toggle-off" | "confirm" | "error" | "pop";

export interface ToneSoundOptions {
  /** Override global opt-in flag for an explicit user-triggered preview. Also bypasses cooldown unless `bypassCooldown` is explicitly `false`. */
  force?: boolean;
  /** Allow playback even when global `toneSoundEnabled` is `false` (used by scoped `ToneSoundProvider`) while still enforcing the 25ms polyphony cooldown. */
  allowGlobal?: boolean;
  /** Explicitly bypass the 25ms polyphony cooldown gate (defaults to `Boolean(force)`). */
  bypassCooldown?: boolean;
  /** Scalar volume multiplier (0..1, default 1; peak gain stays softly clamped). */
  volume?: number;
}

interface ToneSoundSharedState {
  enabled: boolean;
  audioCtx: AudioContext | null;
  lastSoundMs: number;
  listeners: Set<(enabled: boolean) => void>;
}

const TONE_SOUND_STATE_KEY = Symbol.for("tone-ui.sound-state");

function getToneSoundState(): ToneSoundSharedState {
  const host = globalThis as Record<PropertyKey, unknown>;
  let state = host[TONE_SOUND_STATE_KEY] as ToneSoundSharedState | undefined;
  if (!state) {
    state = {
      enabled: false,
      audioCtx: null,
      lastSoundMs: Number.NEGATIVE_INFINITY,
      listeners: new Set(),
    };
    host[TONE_SOUND_STATE_KEY] = state;
  }
  return state;
}

const TONE_SOUND_COOLDOWN_MS = 25;

/** Returns whether optional Tone UI Web Audio micro-acoustics are enabled (default `false`). */
/**
 * Returns true for Simplified and Traditional Chinese BCP-47 locales (`zh`, `zh-CN`, `zh-TW`, etc.).
 */
export function isToneZhLocale(locale?: string): boolean {
  if (!locale) return false;
  const lower = locale.trim().toLowerCase();
  return lower === "zh" || lower.startsWith("zh-");
}

export function isToneSoundEnabled(): boolean {
  return getToneSoundState().enabled;
}

/** Globally toggles Tone UI Web Audio micro-acoustics (strict opt-in; default `false`). */
export function setToneSoundEnabled(enabled: boolean): void {
  const state = getToneSoundState();
  if (state.enabled === enabled) return;
  state.enabled = enabled;
  state.listeners.forEach((listener) => listener(enabled));
}

/** Subscribes to shared `toneSoundEnabled` changes so standalone `useToneSound()` hooks and core sound utilities stay in sync. */
export function subscribeToneSoundEnabled(listener: (enabled: boolean) => void): () => void {
  const state = getToneSoundState();
  state.listeners.add(listener);
  return () => {
    state.listeners.delete(listener);
  };
}

const TONE_SOUND_PROFILES: Record<
  ToneSoundKind,
  readonly [startHz: number, endHz: number, durSec: number, gain: number, wave: OscillatorType]
> = {
  tick: [1200, 620, 0.009, 0.032, "sine"],
  "toggle-on": [680, 1040, 0.014, 0.036, "sine"],
  "toggle-off": [880, 540, 0.014, 0.032, "sine"],
  confirm: [740, 1110, 0.022, 0.038, "triangle"],
  error: [260, 165, 0.024, 0.042, "triangle"],
  pop: [480, 780, 0.012, 0.034, "sine"],
};

function playToneAudioCue(ctx: AudioContext, kind: ToneSoundKind, vol: number): void {
  const [startHz, endHz, dur, baseGain, wave] = TONE_SOUND_PROFILES[kind];
  const now = ctx.currentTime;
  const osc = ctx.createOscillator();
  const gain = ctx.createGain();
  const peak = Math.min(0.08, baseGain * vol);

  osc.type = wave;
  osc.frequency.setValueAtTime(startHz, now);
  osc.frequency.exponentialRampToValueAtTime(Math.max(40, endHz), now + dur);

  gain.gain.setValueAtTime(0.0001, now);
  gain.gain.linearRampToValueAtTime(peak, now + 0.002);
  gain.gain.exponentialRampToValueAtTime(0.0001, now + dur);

  osc.addEventListener(
    "ended",
    () => {
      try {
        osc.disconnect();
        gain.disconnect();
      } catch {
        // Ignore already-disconnected nodes.
      }
    },
    { once: true },
  );

  osc.connect(gain);
  gain.connect(ctx.destination);
  osc.start(now);
  osc.stop(now + dur + 0.004);
}

/**
 * Zero-asset Web Audio micro-acoustic cue (8–24ms low-saturation synthesis).
 * SSR-safe, silent by default until `setToneSoundEnabled(true)`, 25ms polyphony throttle,
 * awaits suspended `AudioContext.resume()` to avoid swallowing the first gesture,
 * and respects both `prefers-reduced-motion: reduce` and `<html data-tone-motion="instant">`.
 */
export function triggerToneSound(
  kind: ToneSoundKind = "tick",
  options?: ToneSoundOptions,
): boolean {
  const state = getToneSoundState();
  const allowed = options?.force || options?.allowGlobal || state.enabled;
  if (!allowed) return false;
  if (typeof window === "undefined") return false;
  if (
    !options?.force &&
    typeof document !== "undefined" &&
    document.documentElement.getAttribute("data-tone-motion") === "instant"
  ) {
    return false;
  }
  if (!options?.force && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) {
    return false;
  }

  const vol = Math.max(0, Math.min(1, options?.volume ?? 1));
  if (vol <= 0) return false;

  const bypassCooldown = options?.bypassCooldown ?? Boolean(options?.force);
  const nowMs = typeof performance !== "undefined" ? performance.now() : Date.now();
  if (!bypassCooldown && nowMs - state.lastSoundMs < TONE_SOUND_COOLDOWN_MS) {
    return false;
  }
  state.lastSoundMs = nowMs;

  try {
    const AudioCtor =
      window.AudioContext ??
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtor) return false;

    if (!state.audioCtx || state.audioCtx.state === "closed") {
      state.audioCtx = new AudioCtor();
    }
    const ctx = state.audioCtx;
    if (ctx.state === "suspended") {
      void ctx
        .resume()
        .then(() => {
          if (ctx.state === "running") {
            playToneAudioCue(ctx, kind, vol);
          }
        })
        .catch(() => {});
      return true;
    }

    playToneAudioCue(ctx, kind, vol);
    return true;
  } catch {
    return false;
  }
}
