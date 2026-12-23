import { Maximize2 } from "lucide-react";

interface PhoneFrameProps {
  src: string;
  alt: string;
  zoomHint: string;
  onInspect: () => void;
}

export function PhoneFrame({ src, alt, zoomHint, onInspect }: PhoneFrameProps) {
  return (
    <div className="mx-auto w-[216px] sm:w-[232px]">
      <div className="group relative rounded-[30px] border border-[var(--tone-border-strong)] bg-[var(--tone-bg-surface)] p-2 shadow-[var(--tone-shadow-lg)]">
        {/* Subtle speaker indicator */}
        <div
          aria-hidden="true"
          className="mx-auto mb-1.5 h-1 w-12 rounded-[var(--tone-radius-pill)] bg-[var(--tone-border-strong)]"
        />

        <button
          type="button"
          onClick={onInspect}
          aria-label={`${zoomHint}: ${alt}`}
          className="tone-focus relative block aspect-[390/844] w-full cursor-zoom-in overflow-hidden rounded-[22px] border border-[var(--tone-border)] bg-[var(--tone-bg-stage)]"
        >
          <img
            src={src}
            alt={alt}
            width={390}
            height={844}
            loading="lazy"
            decoding="async"
            className="block h-full w-full object-cover object-top"
          />

          <span
            aria-hidden="true"
            className="tone-glass-media tone-hover-reveal pointer-events-none absolute inset-x-3 bottom-3 inline-flex items-center justify-center gap-1.5 rounded-[var(--tone-radius-pill)] px-2.5 py-1 text-[12px] font-medium"
          >
            <Maximize2 className="h-3.5 w-3.5" strokeWidth={1.6} />
            <span>{zoomHint}</span>
          </span>
        </button>
      </div>
    </div>
  );
}
