import { Maximize2 } from "lucide-react";

interface WindowFrameProps {
  src: string;
  alt: string;
  urlPath: string;
  zoomHint: string;
  onInspect: () => void;
  priority?: boolean;
  compactChrome?: boolean;
  className?: string;
}

export function WindowFrame({
  src,
  alt,
  urlPath,
  zoomHint,
  onInspect,
  priority = false,
  compactChrome = false,
  className = "",
}: WindowFrameProps) {
  return (
    <div className={`tone-window-shell group relative overflow-hidden ${className}`}>
      {/* Minimalist monochrome window chrome */}
      <div
        className={`flex items-center justify-between gap-3 border-b border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] px-3.5 ${
          compactChrome ? "h-8" : "h-10"
        }`}
      >
        <div className="flex items-center gap-1.5" aria-hidden="true">
          <span className="h-2.5 w-2.5 rounded-full bg-[var(--tone-border-strong)]" />
          <span className="h-2.5 w-2.5 rounded-full bg-[var(--tone-border-strong)]" />
          <span className="h-2.5 w-2.5 rounded-full bg-[var(--tone-border-strong)]" />
        </div>

        <div className="min-w-0 truncate rounded-[var(--tone-radius-sm)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] px-3 py-0.5 font-mono text-[12px] text-[var(--tone-ink-muted)]">
          {urlPath}
        </div>

        <div className="flex w-10 justify-end">
          <button
            type="button"
            onClick={onInspect}
            aria-label={`${zoomHint}: ${alt}`}
            className="tone-focus inline-flex h-6 w-6 items-center justify-center rounded-[var(--tone-radius-sm)] text-[var(--tone-ink-muted)] transition-colors duration-150 hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-ink)]"
          >
            <Maximize2 className="h-3.5 w-3.5" strokeWidth={1.6} />
          </button>
        </div>
      </div>

      {/* Fixed 16:10 real screenshot stage — zero layout shift */}
      <button
        type="button"
        onClick={onInspect}
        aria-label={`${zoomHint}: ${alt}`}
        className="tone-focus relative block aspect-[16/10] w-full cursor-zoom-in overflow-hidden bg-[var(--tone-bg-stage)] text-left"
      >
        <img
          key={src}
          src={src}
          alt={alt}
          width={1440}
          height={900}
          loading={priority ? "eager" : "lazy"}
          decoding={priority ? "sync" : "async"}
          className="tone-stage-enter block h-full w-full object-cover object-top"
        />

        {/* P0-04 Overlay-only media glass pill */}
        <span
          aria-hidden="true"
          className="tone-glass-media tone-hover-reveal pointer-events-none absolute right-3 bottom-3 inline-flex items-center gap-1.5 rounded-[var(--tone-radius-pill)] px-3 py-1.5 text-[12px] font-medium"
        >
          <Maximize2 className="h-3.5 w-3.5" strokeWidth={1.6} />
          <span>{zoomHint}</span>
        </span>
      </button>
    </div>
  );
}
