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
        d="M 106 160 C 106 130.18 130.18 106 160 106 L 352 106 C 381.82 106 406 130.18 406 160 L 406 224 L 352 224 A 128 128 0 0 0 224 352 L 224 406 L 160 406 C 130.18 406 106 381.82 106 352 Z"
        fill="var(--tone-ink)"
      />
      <circle cx="340" cy="340" r="66" fill="var(--tone-ink)" />
    </svg>
  );
}
