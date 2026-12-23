"use client";
/* @tone-ui-primitive */

import {
  AlertCircle,
  FastForward,
  Pause,
  Play,
  RotateCcw,
  RotateCw,
  Volume2,
  VolumeX,
} from "lucide-react";
import * as React from "react";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { toneCn } from "@/lib/tone-cn";
import { resolveToneLocaleDirection } from "@/lib/tone-format";
import { isImeComposing, useToneLocale, useToneMotionMode } from "@/lib/tone-runtime";

export type ToneAudioPlayerSize = "sm" | "md";
export type ToneAudioPlayerTone = "primary" | "accent";

export interface ToneAudioChapterMarker {
  id: string;
  title?: string;
  seconds: number;
}

export interface ToneAudioSilenceRange {
  startSec: number;
  endSec: number;
}

export interface ToneAudioPlayerHandle {
  seekTo: (seconds: number, opts?: { play?: boolean }) => void;
  play: () => void;
  pause: () => void;
  getCurrentTime: () => number;
}

export interface ToneAudioPlayerProps extends Omit<
  React.HTMLAttributes<HTMLDivElement>,
  "title" | "onTimeUpdate" | "onDurationChange"
> {
  /** Optional audio source URL. When omitted, runs a deterministic preview clock for waveform demos and TTS placeholders. */
  src?: string;
  /** Imperative handle for synchronized transcript / chapter seeking and playback control. */
  playerRef?: React.Ref<ToneAudioPlayerHandle>;
  /** Track title shown in standard (`md`) mode. */
  title?: React.ReactNode;
  /** Secondary metadata (e.g. speaker or recording date). */
  subtitle?: React.ReactNode;
  /** Duration in seconds (used when `src` is omitted or before audio metadata loads). */
  duration?: number;
  /** Normalized waveform bar amplitudes in `[0.12, 1]`. */
  peaks?: readonly number[];
  /** Playback rates cycled by the speed button. */
  playbackRates?: readonly number[];
  /** Compact inline pill (`sm`) or full architectural card (`md`). */
  size?: ToneAudioPlayerSize;
  /** Active waveform & play button tint. */
  tone?: ToneAudioPlayerTone;
  /** Show mute toggle in `md` mode (or compact when enabled). */
  showMute?: boolean;
  /** Show -15s / +15s skip buttons for meeting review. */
  showSkipControls?: boolean;
  /** Seconds jumped by skip controls (default `15`). */
  skipSeconds?: number;
  /** Show `current / total` time in compact (`sm`) mode. */
  showDurationInCompact?: boolean;
  /** Optional chapter markers rendered along the scrubber track. */
  chapterMarkers?: readonly ToneAudioChapterMarker[];
  /** Optional silence-skip toggle state. */
  skipSilence?: boolean;
  /** Toggle callback for silence skipping; when provided, renders a subtle skip-silence pill. */
  onSkipSilenceChange?: (enabled: boolean) => void;
  /** Optional silence intervals `[startSec, endSec]` skipped while playing when `skipSilence` is true. */
  silenceRanges?: readonly ToneAudioSilenceRange[];
  /** Initial seek position in seconds applied once metadata is ready. */
  initialSeekSeconds?: number | null;
  locale?: string;
  onPlayChange?: (playing: boolean) => void;
  onSeek?: (seconds: number) => void;
  onTimeUpdate?: (seconds: number) => void;
  onDurationChange?: (seconds: number) => void;
  onAudioError?: (message: string) => void;
}

const DEFAULT_PEAKS: readonly number[] = [
  0.28, 0.44, 0.62, 0.38, 0.76, 0.92, 0.58, 0.46, 0.84, 0.7, 0.52, 0.95, 0.78, 0.42, 0.64, 0.88,
  0.54, 0.36, 0.74, 0.9, 0.66, 0.48, 0.82, 0.6, 0.38, 0.72, 0.86, 0.5, 0.4, 0.68, 0.56, 0.32,
];

export function formatAudioTime(seconds: number): string {
  const safe = Number.isFinite(seconds) && seconds > 0 ? Math.floor(seconds) : 0;
  const hrs = Math.floor(safe / 3600);
  const mins = Math.floor((safe % 3600) / 60);
  const secs = safe % 60;
  if (hrs > 0) {
    return `${hrs}:${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
  }
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

export const ToneAudioPlayer = React.forwardRef<HTMLDivElement, ToneAudioPlayerProps>(
  function ToneAudioPlayer(
    {
      src,
      playerRef,
      title,
      subtitle,
      duration: fallbackDuration = 94,
      peaks = DEFAULT_PEAKS,
      playbackRates = [1, 1.25, 1.5, 2],
      size = "md",
      tone = "primary",
      showMute = true,
      showSkipControls = false,
      skipSeconds = 15,
      showDurationInCompact = false,
      chapterMarkers,
      skipSilence = false,
      onSkipSilenceChange,
      silenceRanges,
      initialSeekSeconds = null,
      locale: localeProp,
      onPlayChange,
      onSeek,
      onTimeUpdate,
      onDurationChange,
      onAudioError,
      className = "",
      style,
      ...rest
    },
    ref,
  ) {
    const locale = useToneLocale(localeProp);
    const isZh = locale === "zh" || locale === "zh-tw";
    const isRtl = resolveToneLocaleDirection(locale) === "rtl";
    const motionMode = useToneMotionMode();
    const audioRef = React.useRef<HTMLAudioElement | null>(null);
    const trackRef = React.useRef<HTMLDivElement | null>(null);
    const pendingSeekRef = React.useRef<{ seconds: number; play: boolean } | null>(null);
    const lastSilenceJumpRef = React.useRef<number>(-1);
    const currentTimeRef = React.useRef(0);

    const defaultRateIdx = React.useMemo(() => {
      const idx = playbackRates.indexOf(1);
      return idx >= 0 ? idx : 0;
    }, [playbackRates]);

    const [playing, setPlaying] = React.useState(false);
    const [muted, setMuted] = React.useState(false);
    const [rateIndex, setRateIndex] = React.useState(defaultRateIdx);
    const [currentTime, setCurrentTime] = React.useState(0);
    const [mediaDuration, setMediaDuration] = React.useState(fallbackDuration);
    const [dragging, setDragging] = React.useState(false);
    const [buffering, setBuffering] = React.useState(false);
    const [audioError, setAudioError] = React.useState<string | null>(null);

    const effectiveDuration = Math.max(1, mediaDuration || fallbackDuration);
    const progress = Math.min(1, Math.max(0, currentTime / effectiveDuration));
    const currentRate = playbackRates[rateIndex] ?? playbackRates[0] ?? 1;

    React.useEffect(() => {
      setRateIndex((prev) => (prev < playbackRates.length ? prev : defaultRateIdx));
    }, [defaultRateIdx, playbackRates.length]);

    React.useEffect(() => {
      currentTimeRef.current = currentTime;
    }, [currentTime]);

    React.useEffect(() => {
      setAudioError(null);
      setBuffering(false);
      lastSilenceJumpRef.current = -1;
      if (!src) {
        setMediaDuration(fallbackDuration);
      }
    }, [fallbackDuration, src]);

    // Deterministic preview timer when no audio `src` is provided
    React.useEffect(() => {
      if (src || !playing) return;
      const tickMs = 100;
      const id = window.setInterval(() => {
        setCurrentTime((prev) => {
          const next = prev + (tickMs / 1000) * currentRate;
          if (next >= effectiveDuration) {
            setPlaying(false);
            onPlayChange?.(false);
            onTimeUpdate?.(0);
            return 0;
          }
          onTimeUpdate?.(next);
          return next;
        });
      }, tickMs);
      return () => window.clearInterval(id);
    }, [src, playing, currentRate, effectiveDuration, onPlayChange, onTimeUpdate]);

    // Sync HTMLAudioElement playback rate & mute
    React.useEffect(() => {
      const el = audioRef.current;
      if (!el) return;
      el.playbackRate = currentRate;
      el.muted = muted;
    }, [currentRate, muted]);

    const applySeek = React.useCallback(
      (seconds: number, opts?: { play?: boolean }) => {
        const clamped = Math.min(effectiveDuration, Math.max(0, seconds));
        setCurrentTime(clamped);
        currentTimeRef.current = clamped;
        onSeek?.(clamped);
        onTimeUpdate?.(clamped);

        const el = audioRef.current;
        if (src && el) {
          if (el.readyState < 1) {
            pendingSeekRef.current = { seconds: clamped, play: Boolean(opts?.play) };
            el.load();
            return;
          }
          try {
            el.currentTime = clamped;
          } catch {
            pendingSeekRef.current = { seconds: clamped, play: Boolean(opts?.play) };
          }
          if (opts?.play) {
            setAudioError(null);
            void el.play().catch(() => {
              setPlaying(false);
              onPlayChange?.(false);
            });
          }
        } else if (opts?.play) {
          setPlaying(true);
          onPlayChange?.(true);
        }
      },
      [effectiveDuration, onPlayChange, onSeek, onTimeUpdate, src],
    );

    // Apply initial seek once per change
    const appliedInitialSeekRef = React.useRef<number | null>(null);
    React.useEffect(() => {
      if (
        initialSeekSeconds === null ||
        initialSeekSeconds === undefined ||
        !Number.isFinite(initialSeekSeconds) ||
        initialSeekSeconds < 0
      ) {
        return;
      }
      if (appliedInitialSeekRef.current === initialSeekSeconds) return;
      appliedInitialSeekRef.current = initialSeekSeconds;
      applySeek(initialSeekSeconds, { play: false });
    }, [applySeek, initialSeekSeconds]);

    const playAudio = React.useCallback(() => {
      const el = audioRef.current;
      if (src && el) {
        setAudioError(null);
        void el.play().catch(() => {
          setPlaying(false);
          onPlayChange?.(false);
        });
        return;
      }
      setPlaying(true);
      onPlayChange?.(true);
    }, [onPlayChange, src]);

    const pauseAudio = React.useCallback(() => {
      const el = audioRef.current;
      if (src && el) {
        el.pause();
        return;
      }
      setPlaying(false);
      onPlayChange?.(false);
    }, [onPlayChange, src]);

    React.useImperativeHandle(
      playerRef,
      () => ({
        seekTo: applySeek,
        play: playAudio,
        pause: pauseAudio,
        getCurrentTime: () => currentTimeRef.current,
      }),
      [applySeek, pauseAudio, playAudio],
    );

    const togglePlay = () => {
      if (playing) {
        pauseAudio();
      } else {
        playAudio();
      }
    };

    const seekToFraction = React.useCallback(
      (fraction: number) => {
        const clamped = Math.min(1, Math.max(0, fraction));
        applySeek(clamped * effectiveDuration);
      },
      [applySeek, effectiveDuration],
    );

    const handlePointerSeek = React.useCallback(
      (clientX: number) => {
        const rect = trackRef.current?.getBoundingClientRect();
        if (!rect || rect.width <= 0) return;
        const fraction = isRtl
          ? (rect.right - clientX) / rect.width
          : (clientX - rect.left) / rect.width;
        seekToFraction(fraction);
      },
      [isRtl, seekToFraction],
    );

    const cycleRate = () => {
      if (playbackRates.length <= 1) return;
      setRateIndex((prev) => (prev + 1) % playbackRates.length);
    };

    const activeBarClass = tone === "accent" ? "bg-[var(--tone-accent)]" : "bg-[var(--tone-ink)]";
    const playBtnClass =
      tone === "accent"
        ? "bg-[var(--tone-accent-solid)] text-[var(--tone-ink-on-accent)] shadow-[var(--tone-bevel-solid)] hover:bg-[var(--tone-accent-solid-hover)]"
        : "bg-[var(--tone-primary)] text-[var(--tone-ink-on-primary)] shadow-[var(--tone-bevel-primary)] hover:bg-[var(--tone-primary-hover)]";

    const barCount = peaks.length;
    const activeIndex = Math.floor(progress * barCount);
    const canShowMute = showMute && (size === "md" || showSkipControls);

    return (
      <div
        ref={ref}
        data-slot="audio-player"
        data-size={size}
        data-state={playing ? "playing" : "paused"}
        style={{ fontFamily: "var(--tone-font-sans)", ...style }}
        className={toneCn(
          "tone-card flex w-full min-w-0 flex-col",
          size === "sm"
            ? "gap-1.5 rounded-[var(--tone-radius-lg)] px-3 py-2"
            : "gap-3 rounded-[var(--tone-radius-lg)] p-4",
          className,
        )}
        {...rest}
      >
        {src ? (
          <audio
            ref={audioRef}
            src={src}
            preload="metadata"
            onLoadedMetadata={(e) => {
              const el = e.currentTarget;
              const d = el.duration;
              if (Number.isFinite(d) && d > 0) {
                setMediaDuration(d);
                onDurationChange?.(d);
              }
              setAudioError(null);
              if (pendingSeekRef.current) {
                const pending = pendingSeekRef.current;
                pendingSeekRef.current = null;
                const target =
                  Number.isFinite(d) && d > 0 ? Math.min(d, pending.seconds) : pending.seconds;
                try {
                  el.currentTime = target;
                  setCurrentTime(target);
                  currentTimeRef.current = target;
                } catch {
                  // Ignore if media cannot seek yet
                }
                if (pending.play) {
                  void el.play().catch(() => {
                    setPlaying(false);
                    onPlayChange?.(false);
                  });
                }
              }
            }}
            onPlay={() => {
              setPlaying(true);
              setAudioError(null);
              onPlayChange?.(true);
            }}
            onPause={() => {
              setPlaying(false);
              onPlayChange?.(false);
            }}
            onWaiting={() => setBuffering(true)}
            onCanPlay={() => setBuffering(false)}
            onTimeUpdate={(e) => {
              if (dragging) return;
              const el = e.currentTarget;
              let now = el.currentTime;
              if (skipSilence && !el.paused && silenceRanges && silenceRanges.length > 0) {
                for (let i = 0; i < silenceRanges.length; i += 1) {
                  const range = silenceRanges[i];
                  if (now >= range.startSec + 0.15 && now < range.endSec - 0.2) {
                    const target = Math.max(range.startSec, range.endSec - 0.15);
                    if (Math.abs(lastSilenceJumpRef.current - target) > 0.25) {
                      lastSilenceJumpRef.current = target;
                      el.currentTime = target;
                      now = target;
                    }
                    break;
                  }
                }
              }
              setCurrentTime(now);
              currentTimeRef.current = now;
              onTimeUpdate?.(now);
            }}
            onEnded={() => {
              setPlaying(false);
              setBuffering(false);
              onPlayChange?.(false);
            }}
            onError={() => {
              const msg = isZh ? "音频加载失败，请重试" : "Audio failed to load";
              setPlaying(false);
              setBuffering(false);
              setAudioError(msg);
              onPlayChange?.(false);
              onAudioError?.(msg);
            }}
          />
        ) : null}

        {size === "md" && (title || subtitle) ? (
          <div className="flex items-baseline justify-between gap-3">
            <div className="min-w-0">
              {title ? (
                <div className="truncate text-[length:var(--tone-text-caption)] font-medium text-[var(--tone-ink)]">
                  {title}
                </div>
              ) : null}
              {subtitle ? (
                <div className="truncate text-[length:var(--tone-text-sm)] text-[var(--tone-ink-muted)]">
                  {subtitle}
                </div>
              ) : null}
            </div>
            <span className="tone-tabular shrink-0 text-[length:var(--tone-text-sm)] text-[var(--tone-ink-muted)]">
              {formatAudioTime(currentTime)} / {formatAudioTime(effectiveDuration)}
            </span>
          </div>
        ) : null}

        <div className="flex flex-wrap items-center gap-2 sm:flex-nowrap sm:gap-2.5">
          <div className="flex shrink-0 items-center gap-1">
            {showSkipControls ? (
              <button
                type="button"
                onClick={() => applySeek(currentTimeRef.current - skipSeconds)}
                aria-label={isZh ? `快退 ${skipSeconds} 秒` : `Rewind ${skipSeconds}s`}
                title={isZh ? `快退 ${skipSeconds} 秒` : `Rewind ${skipSeconds}s`}
                className="tone-focus tone-pressable tone-press-icon tone-touch-target inline-flex size-7 cursor-pointer items-center justify-center rounded-[var(--tone-radius-sm)] text-[var(--tone-ink-secondary)] transition-colors duration-[var(--tone-dur-micro)] ease-[var(--tone-ease-out)] hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-ink)]"
              >
                <RotateCcw size={14} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
              </button>
            ) : null}

            <button
              type="button"
              onClick={togglePlay}
              aria-label={
                playing ? (isZh ? "暂停播放" : "Pause audio") : isZh ? "开始播放" : "Play audio"
              }
              className={toneCn(
                "tone-focus tone-pressable tone-press-icon tone-touch-target inline-flex shrink-0 cursor-pointer items-center justify-center rounded-full",
                size === "sm" ? "size-8" : "size-9",
                playBtnClass,
              )}
            >
              {playing ? (
                <Pause
                  size={size === "sm" ? 13 : 15}
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
              ) : (
                <Play
                  size={size === "sm" ? 13 : 15}
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                  className="translate-x-[0.5px]"
                />
              )}
            </button>

            {showSkipControls ? (
              <button
                type="button"
                onClick={() => applySeek(currentTimeRef.current + skipSeconds)}
                aria-label={isZh ? `快进 ${skipSeconds} 秒` : `Forward ${skipSeconds}s`}
                title={isZh ? `快进 ${skipSeconds} 秒` : `Forward ${skipSeconds}s`}
                className="tone-focus tone-pressable tone-press-icon tone-touch-target inline-flex size-7 cursor-pointer items-center justify-center rounded-[var(--tone-radius-sm)] text-[var(--tone-ink-secondary)] transition-colors duration-[var(--tone-dur-micro)] ease-[var(--tone-ease-out)] hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-ink)]"
              >
                <RotateCw size={14} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
              </button>
            ) : null}
          </div>

          {/* Interactive Waveform Scrubber with Optional Chapter Markers */}
          <div
            ref={trackRef}
            role="slider"
            tabIndex={0}
            aria-label={isZh ? "音频进度" : "Audio progress"}
            aria-valuemin={0}
            aria-valuemax={Math.round(effectiveDuration)}
            aria-valuenow={Math.round(currentTime)}
            aria-valuetext={`${formatAudioTime(currentTime)} / ${formatAudioTime(effectiveDuration)}`}
            onPointerDown={(e) => {
              e.currentTarget.setPointerCapture(e.pointerId);
              setDragging(true);
              handlePointerSeek(e.clientX);
            }}
            onPointerMove={(e) => {
              if (!dragging) return;
              handlePointerSeek(e.clientX);
            }}
            onPointerUp={() => setDragging(false)}
            onPointerCancel={() => setDragging(false)}
            onKeyDown={(e) => {
              if (isImeComposing(e)) return;
              const step = e.shiftKey ? skipSeconds : 5;
              const forwardKey = isRtl ? "ArrowLeft" : "ArrowRight";
              const backwardKey = isRtl ? "ArrowRight" : "ArrowLeft";
              if (e.key === forwardKey) {
                e.preventDefault();
                seekToFraction((currentTime + step) / effectiveDuration);
              } else if (e.key === backwardKey) {
                e.preventDefault();
                seekToFraction((currentTime - step) / effectiveDuration);
              } else if (e.key === "Home") {
                e.preventDefault();
                seekToFraction(0);
              } else if (e.key === "End") {
                e.preventDefault();
                seekToFraction(1);
              } else if (e.key === " ") {
                e.preventDefault();
                togglePlay();
              }
            }}
            className={toneCn(
              "tone-focus tone-touch-target group relative flex min-w-[120px] flex-1 cursor-pointer touch-none items-center gap-[3px] rounded-[var(--tone-radius-sm)] px-1 select-none",
              size === "sm" ? "h-7" : "h-9",
            )}
          >
            {peaks.map((amp, idx) => {
              const barPos = (idx + 0.5) / barCount;
              const isPlayed = barPos <= progress;
              const isCurrent = playing && idx === activeIndex;
              const clampedAmp = Math.min(1, Math.max(0.16, amp));
              const pulseBoost =
                isCurrent && motionMode === "normal" ? Math.min(1, clampedAmp + 0.14) : clampedAmp;
              return (
                <span
                  key={idx}
                  aria-hidden="true"
                  style={{ height: `${Math.round(pulseBoost * 100)}%` }}
                  className={toneCn(
                    "min-w-[2px] flex-1 rounded-[var(--tone-radius-pill)] transition-[background-color,height] duration-[var(--tone-dur-micro)] ease-[var(--tone-ease-out)]",
                    isPlayed
                      ? activeBarClass
                      : "bg-[var(--tone-border-strong)] group-hover:bg-[var(--tone-ink-faint)]",
                  )}
                />
              );
            })}
            {chapterMarkers && chapterMarkers.length > 0
              ? chapterMarkers.map((marker) => {
                  const pct = Math.min(99, Math.max(1, (marker.seconds / effectiveDuration) * 100));
                  return (
                    <span
                      key={marker.id}
                      aria-hidden="true"
                      title={marker.title}
                      style={{ left: `${pct}%` }}
                      className="pointer-events-none absolute top-0.5 bottom-0.5 w-[2px] -translate-x-1/2 rounded-full bg-[var(--tone-accent)] opacity-75"
                    />
                  );
                })
              : null}
          </div>

          {size === "sm" ? (
            <span className="tone-tabular shrink-0 text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
              {showDurationInCompact
                ? `${formatAudioTime(currentTime)} / ${formatAudioTime(effectiveDuration)}`
                : formatAudioTime(currentTime)}
            </span>
          ) : null}

          <div className="flex shrink-0 items-center gap-1">
            {onSkipSilenceChange ? (
              <button
                type="button"
                aria-pressed={skipSilence}
                onClick={() => onSkipSilenceChange(!skipSilence)}
                aria-label={isZh ? "跳过静音" : "Skip silence"}
                title={isZh ? "跳过静音" : "Skip silence"}
                className={toneCn(
                  "tone-focus tone-pressable tone-touch-target inline-flex h-7 cursor-pointer items-center gap-1 rounded-[var(--tone-radius-sm)] px-2 text-[length:var(--tone-text-xs)] font-medium transition-colors duration-[var(--tone-dur-micro)] ease-[var(--tone-ease-out)]",
                  skipSilence
                    ? "bg-[var(--tone-bg-selected)] text-[var(--tone-ink)]"
                    : "text-[var(--tone-ink-muted)] hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-ink)]",
                )}
              >
                <FastForward size={13} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                <span className="hidden sm:inline">{isZh ? "跳过静音" : "Skip silence"}</span>
              </button>
            ) : null}

            {playbackRates.length > 1 ? (
              <button
                type="button"
                onClick={cycleRate}
                aria-label={isZh ? "切换播放倍速" : "Cycle playback speed"}
                className="tone-focus tone-pressable tone-tabular tone-touch-target inline-flex h-7 min-w-[44px] cursor-pointer items-center justify-center rounded-[var(--tone-radius-sm)] px-1.5 text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink-secondary)] transition-colors duration-[var(--tone-dur-micro)] ease-[var(--tone-ease-out)] hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-ink)]"
              >
                {currentRate}×
              </button>
            ) : null}

            {canShowMute ? (
              <button
                type="button"
                onClick={() => setMuted((prev) => !prev)}
                aria-label={muted ? (isZh ? "取消静音" : "Unmute") : isZh ? "静音" : "Mute"}
                className="tone-focus tone-pressable tone-press-icon tone-touch-target inline-flex size-7 cursor-pointer items-center justify-center rounded-[var(--tone-radius-sm)] text-[var(--tone-ink-muted)] transition-colors duration-[var(--tone-dur-micro)] ease-[var(--tone-ease-out)] hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-ink)]"
              >
                {muted ? (
                  <VolumeX size={15} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                ) : (
                  <Volume2 size={15} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                )}
              </button>
            ) : null}
          </div>
        </div>

        {audioError ? (
          <div className="flex items-center justify-between gap-2 rounded-[var(--tone-radius-sm)] bg-[var(--tone-danger-soft)] px-2.5 py-1 text-[length:var(--tone-text-xs)] text-[var(--tone-danger-ink)]">
            <span className="inline-flex items-center gap-1.5">
              <AlertCircle size={13} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
              {audioError}
            </span>
            <button
              type="button"
              onClick={() => {
                setAudioError(null);
                audioRef.current?.load();
              }}
              className="tone-focus cursor-pointer font-medium underline underline-offset-2"
            >
              {isZh ? "重试" : "Retry"}
            </button>
          </div>
        ) : buffering ? (
          <div className="text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
            {isZh ? "正在缓冲音频…" : "Buffering audio…"}
          </div>
        ) : null}
      </div>
    );
  },
);

ToneAudioPlayer.displayName = "ToneAudioPlayer";

export const AudioPlayer = ToneAudioPlayer;
export type AudioPlayerProps = ToneAudioPlayerProps;
export type AudioPlayerSize = ToneAudioPlayerSize;
export type AudioPlayerTone = ToneAudioPlayerTone;
