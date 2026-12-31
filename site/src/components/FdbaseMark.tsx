interface FdbaseMarkProps {
  size?: number;
  className?: string;
}

/**
 * Official FDBase S1 solid stele + single circular core brand mark (pure monochrome).
 * Both the upper-left stele and the bottom-right core adapt to --tone-ink.
 */
export function FdbaseMark({ size = 28, className = "" }: FdbaseMarkProps) {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="96 96 320 320"
      width={size}
      height={size}
      fill="none"
      aria-hidden="true"
      className={className}
    >
      <path
        d="M 106 256 C 106 128.5 128.5 106 256 106 C 372 106 401.09 124.62 405.39 224 L 352 224 A 128 128 0 0 0 224 352 L 224 405.39 C 124.62 401.09 106 372 106 256 Z"
        fill="var(--tone-ink)"
      />
      <circle cx="340" cy="340" r="66" fill="var(--tone-ink)" />
    </svg>
  );
}
