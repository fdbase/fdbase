"use client";
/* @tone-ui-primitive */

import { Pause, Play, Volume2, VolumeX } from "lucide-react";
import * as React from "react";
import { toneCn } from "@/lib/tone-cn";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { isImeComposing, useToneLocale, useToneMotionMode } from "@/lib/tone-runtime";

export type ToneAudioPlayerSize = "sm" | "md";
export type ToneAudioPlayerTone = "primary" | "accent";

export interface ToneAudioPlayerProps extends Omit<React.HTMLAttributes<HTMLDivElement>, "title"> {
  /** Optional audio source URL. When omitted, runs a deterministic preview clock for waveform demos and TTS placeholders. */
  src?: string;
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
  /** Show mute toggle in `md` mode. */
  showMute?: boolean;
  locale?: string;
  onPlayChange?: (playing: boolean) => void;
  onSeek?: (seconds: number) => void;
}

const DEFAULT_PEAKS: readonly number[] = [
  0.28, 0.44, 0.62, 0.38, 0.76, 0.92, 0.58, 0.46, 0.84, 0.7, 0.52, 0.95, 0.78, 0.42, 0.64, 0.88,
  0.54, 0.36, 0.74, 0.9, 0.66, 0.48, 0.82, 0.6, 0.38, 0.72, 0.86, 0.5, 0.4, 0.68, 0.56, 0.32,
];

function formatAudioTime(seconds: number): string {
  const safe = Number.isFinite(seconds) && seconds > 0 ? Math.floor(seconds) : 0;
  const mins = Math.floor(safe / 60);
  const secs = safe % 60;
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

export const ToneAudioPlayer = React.forwardRef<HTMLDivElement, ToneAudioPlayerProps>(
  function ToneAudioPlayer(
    {
      src,
      title,
      subtitle,
      duration: fallbackDuration = 94,
      peaks = DEFAULT_PEAKS,
      playbackRates = [1, 1.25, 1.5, 2],
      size = "md",
      tone = "primary",
      showMute = true,
      locale: localeProp,
      onPlayChange,
      onSeek,
      className = "",
      style,
      ...rest
    },
    ref,
  ) {
    const locale = useToneLocale(localeProp);
    const isZh = locale === "zh" || locale === "zh-tw";
    const motionMode = useToneMotionMode();
    const audioRef = React.useRef<HTMLAudioElement | null>(null);
    const trackRef = React.useRef<HTMLDivElement | null>(null);

    const [playing, setPlaying] = React.useState(false);
    const [muted, setMuted] = React.useState(false);
    const [rateIndex, setRateIndex] = React.useState(0);
    const [currentTime, setCurrentTime] = React.useState(0);
    const [mediaDuration, setMediaDuration] = React.useState(fallbackDuration);
    const [dragging, setDragging] = React.useState(false);

    const effectiveDuration = Math.max(1, mediaDuration || fallbackDuration);
    const progress = Math.min(1, Math.max(0, currentTime / effectiveDuration));
    const currentRate = playbackRates[rateIndex] ?? 1;

    React.useEffect(() => {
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
            return 0;
          }
          return next;
        });
      }, tickMs);
      return () => window.clearInterval(id);
    }, [src, playing, currentRate, effectiveDuration, onPlayChange]);

    // Sync HTMLAudioElement playback rate & mute
    React.useEffect(() => {
      const el = audioRef.current;
      if (!el) return;
      el.playbackRate = currentRate;
      el.muted = muted;
    }, [currentRate, muted]);

    const togglePlay = () => {
      const el = audioRef.current;
      if (src && el) {
        if (playing) {
          el.pause();
          setPlaying(false);
          onPlayChange?.(false);
        } else {
          void el.play().catch(() => {});
          setPlaying(true);
          onPlayChange?.(true);
        }
        return;
      }
      setPlaying((prev) => {
        const next = !prev;
        onPlayChange?.(next);
        return next;
      });
    };

    const seekToFraction = React.useCallback(
      (fraction: number) => {
        const clamped = Math.min(1, Math.max(0, fraction));
        const nextSeconds = clamped * effectiveDuration;
        setCurrentTime(nextSeconds);
        if (src && audioRef.current) {
          audioRef.current.currentTime = nextSeconds;
        }
        onSeek?.(nextSeconds);
      },
      [effectiveDuration, onSeek, src],
    );

    const handlePointerSeek = React.useCallback(
      (clientX: number) => {
        const rect = trackRef.current?.getBoundingClientRect();
        if (!rect || rect.width <= 0) return;
        seekToFraction((clientX - rect.left) / rect.width);
      },
      [seekToFraction],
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
            ? "rounded-[var(--tone-radius-lg)] px-3 py-2.5"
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
              const d = e.currentTarget.duration;
              if (Number.isFinite(d) && d > 0) setMediaDuration(d);
            }}
            onTimeUpdate={(e) => {
              if (!dragging) setCurrentTime(e.currentTarget.currentTime);
            }}
            onEnded={() => {
              setPlaying(false);
              onPlayChange?.(false);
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

        <div className="flex items-center gap-3">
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

          {/* Interactive Waveform Scrubber */}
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
              const step = e.shiftKey ? 10 : 5;
              if (e.key === "ArrowRight") {
                e.preventDefault();
                seekToFraction((currentTime + step) / effectiveDuration);
              } else if (e.key === "ArrowLeft") {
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
              "tone-focus tone-touch-target group relative flex min-w-0 flex-1 cursor-pointer touch-none items-center gap-[3px] rounded-[var(--tone-radius-sm)] px-1 select-none",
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
          </div>

          {size === "sm" ? (
            <span className="tone-tabular shrink-0 text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
              {formatAudioTime(currentTime)}
            </span>
          ) : null}

          <div className="flex shrink-0 items-center gap-1">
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

            {size === "md" && showMute ? (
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
      </div>
    );
  },
);

ToneAudioPlayer.displayName = "ToneAudioPlayer";

export const AudioPlayer = ToneAudioPlayer;
export type AudioPlayerProps = ToneAudioPlayerProps;
export type AudioPlayerSize = ToneAudioPlayerSize;
export type AudioPlayerTone = ToneAudioPlayerTone;
