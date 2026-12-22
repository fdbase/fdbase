interface FdbaseMarkProps {
  size?: number;
  className?: string;
}

/**
 * Official FDBase triple-concentric dual-arc brand mark (TN-BRAND-111).
 * Outer rounded square adapts to --tone-ink; inner quadrant glows with FDBase Cobalt (--tone-accent).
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
      <path
        d="M 268 352 A 84 84 0 0 1 352 268 L 406 268 L 406 352 C 406 381.82 381.82 406 352 406 L 268 406 Z"
        fill="var(--tone-accent)"
      />
    </svg>
  );
}
