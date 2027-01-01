/**
 * Global auto-tooltip for truncated / clipped text (`cut-text.ts`).
 * On pointerover, detects elements clipped by `.truncate` / `.line-clamp` / `<input>`
 * and applies a native `title` tooltip with the full text, strictly skipping password
 * inputs and sensitive elements. On pointerout, restores/removes `title` only if it
 * still equals the value written by this module.
 */

const SENSITIVE_AUTOCOMPLETE = new Set([
  'current-password',
  'new-password',
  'one-time-code',
  'cc-number',
  'cc-csc',
]);

const CLIP_CANDIDATE_CLASSES = [
  'truncate',
  'tone-text--truncate',
  'truncate-first',
  'line-clamp',
];

export interface CutTextElementLike {
  tagName?: string;
  type?: string;
  value?: string;
  textContent: string | null;
  scrollWidth: number;
  clientWidth: number;
  scrollHeight: number;
  clientHeight: number;
  classList?: { contains(name: string): boolean };
  getAttribute(name: string): string | null;
  setAttribute(name: string, value: string): void;
  removeAttribute(name: string): void;
  parentElement?: CutTextElementLike | null;
}

export interface CutTextComputedStyleLike {
  fontSize?: string;
  overflow?: string;
  overflowX?: string;
  overflowY?: string;
  textOverflow?: string;
  webkitLineClamp?: string;
}

export interface CutTextEventTargetLike {
  addEventListener(type: string, listener: (event: { target: unknown }) => void, options?: boolean | AddEventListenerOptions): void;
  removeEventListener(type: string, listener: (event: { target: unknown }) => void, options?: boolean | EventListenerOptions): void;
}

function hasSensitiveAttribute(el: CutTextElementLike): boolean {
  if (
    el.getAttribute('data-sensitive') !== null ||
    el.getAttribute('data-no-tooltip') !== null ||
    el.getAttribute('data-secret') !== null ||
    el.getAttribute('data-cut-text') === 'off'
  ) {
    return true;
  }
  const autocomplete = (el.getAttribute('autocomplete') ?? '').trim().toLowerCase();
  if (autocomplete && SENSITIVE_AUTOCOMPLETE.has(autocomplete)) {
    return true;
  }
  return false;
}

/**
 * Returns true if the element (or any ancestor) holds sensitive data such as a password
 * input or `data-sensitive` marker and must NEVER expose its contents in a tooltip.
 */
export function isSensitiveElement(el: CutTextElementLike | null | undefined): boolean {
  let cursor: CutTextElementLike | null | undefined = el;
  let depth = 0;
  while (cursor && depth < 16) {
    const tag = (cursor.tagName ?? '').toUpperCase();
    if (tag === 'INPUT') {
      const inputType = (cursor.type ?? cursor.getAttribute('type') ?? 'text').toLowerCase();
      if (inputType === 'password') {
        return true;
      }
    }
    if (hasSensitiveAttribute(cursor)) {
      return true;
    }
    cursor = cursor.parentElement;
    depth += 1;
  }
  return false;
}

function isClipCandidate(el: CutTextElementLike): boolean {
  const tag = (el.tagName ?? '').toUpperCase();
  if (tag === 'INPUT') return true;
  if (el.classList) {
    for (const cls of CLIP_CANDIDATE_CLASSES) {
      if (el.classList.contains(cls)) return true;
    }
  }
  return false;
}

function resolveFontSizePx(
  el: CutTextElementLike,
  getStyle?: (target: CutTextElementLike) => CutTextComputedStyleLike | null,
): number {
  const style = getStyle ? getStyle(el) : null;
  const parsed = style?.fontSize ? Number.parseFloat(style.fontSize) : Number.NaN;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 14;
}

/**
 * Computes the full tooltip text if `el` is visibly clipped/truncated; returns null otherwise.
 * Strictly returns null for password inputs and sensitive elements.
 */
export function getClippedTooltipText(
  el: CutTextElementLike | null | undefined,
  getStyle?: (target: CutTextElementLike) => CutTextComputedStyleLike | null,
): string | null {
  if (!el || isSensitiveElement(el)) return null;

  const tag = (el.tagName ?? '').toUpperCase();
  if (tag === 'INPUT') {
    const inputType = (el.type ?? el.getAttribute('type') ?? 'text').toLowerCase();
    if (
      inputType === 'password' ||
      inputType === 'hidden' ||
      inputType === 'checkbox' ||
      inputType === 'radio' ||
      inputType === 'range' ||
      inputType === 'file'
    ) {
      return null;
    }
    if (el.scrollWidth - el.clientWidth <= 1) return null;
    const val = (el.value ?? '').trim();
    return val.length > 0 ? val : null;
  }

  const fontSize = resolveFontSizePx(el, getStyle);
  const clippedVertically = el.scrollHeight - el.clientHeight > fontSize / 2;
  const clippedHorizontally = el.scrollWidth - el.clientWidth > 1;
  if (!clippedVertically && !clippedHorizontally) return null;

  const text = (el.textContent ?? '').replace(/\s+/g, ' ').trim();
  return text.length > 0 ? text : null;
}

function findCandidateElement(rawTarget: unknown): CutTextElementLike | null {
  let cursor = rawTarget as CutTextElementLike | null | undefined;
  let depth = 0;
  while (cursor && typeof cursor.getAttribute === 'function' && depth < 6) {
    if (isClipCandidate(cursor)) return cursor;
    cursor = cursor.parentElement;
    depth += 1;
  }
  return null;
}

export interface InstallCutTextOptions {
  target?: CutTextEventTargetLike;
  getComputedStyle?: (el: CutTextElementLike) => CutTextComputedStyleLike | null;
}

/**
 * Installs window-level pointerover/pointerout listeners that dynamically attach
 * native `title` tooltips to clipped text elements and cleanly restore on pointerout.
 */
export function installCutTextTooltips(options: InstallCutTextOptions = {}): () => void {
  const root: CutTextEventTargetLike | undefined =
    options.target ?? (typeof window !== 'undefined' ? window : undefined);
  if (!root) return () => undefined;

  const getStyle =
    options.getComputedStyle ??
    (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function'
      ? (el: CutTextElementLike) => {
          try {
            return window.getComputedStyle(el as unknown as Element);
          } catch {
            return null;
          }
        }
      : undefined);

  let activeEl: CutTextElementLike | null = null;
  let appliedTitle: string | null = null;
  let hadTitleBefore = false;
  let previousTitle: string | null = null;

  const restoreActive = () => {
    if (activeEl && appliedTitle !== null) {
      // Only restore if the element's current title still matches what we wrote.
      if (activeEl.getAttribute('title') === appliedTitle) {
        if (hadTitleBefore && previousTitle !== null) {
          activeEl.setAttribute('title', previousTitle);
        } else {
          activeEl.removeAttribute('title');
        }
      }
    }
    activeEl = null;
    appliedTitle = null;
    hadTitleBefore = false;
    previousTitle = null;
  };

  const onPointerOver = (event: { target: unknown }) => {
    const candidate = findCandidateElement(event.target);
    if (candidate === activeEl) return;
    restoreActive();
    if (!candidate) return;

    // Never overwrite a non-empty author-supplied title.
    const existing = candidate.getAttribute('title');
    if (existing !== null && existing.trim().length > 0) return;

    const clippedText = getClippedTooltipText(candidate, getStyle);
    if (!clippedText) return;

    activeEl = candidate;
    appliedTitle = clippedText;
    hadTitleBefore = existing !== null;
    previousTitle = existing;
    candidate.setAttribute('title', clippedText);
  };

  const onPointerOut = (event: { target: unknown }) => {
    if (!activeEl) return;
    const target = event.target as CutTextElementLike | null | undefined;
    if (target === activeEl || findCandidateElement(target) === activeEl) {
      restoreActive();
    }
  };

  root.addEventListener('pointerover', onPointerOver, { passive: true });
  root.addEventListener('pointerout', onPointerOut, { passive: true });

  return () => {
    restoreActive();
    root.removeEventListener('pointerover', onPointerOver);
    root.removeEventListener('pointerout', onPointerOut);
  };
}

let singletonInstalled = false;

/**
 * Idempotently installs global cut-text tooltips once per browser window.
 */
export function ensureCutTextInstalled(): void {
  if (singletonInstalled || typeof window === 'undefined') return;
  singletonInstalled = true;
  installCutTextTooltips();
}
