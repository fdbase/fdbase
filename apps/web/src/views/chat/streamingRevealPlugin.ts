/* ==========================================================================
   ZCode 4th-Gen Opacity-Only Streaming Reveal Rehype Plugin
   Zero second copy of text (`visibleText` forbidden): full text mounts on
   frame 1 and only CSS `opacity` animates (`300ms ease-out`) with a bounded
   cross-frame adaptive clock, CJK char-by-char / Latin word segmentation,
   and strict message- and block-level anti-flash guards.
   ========================================================================== */

import { isClosingFence, matchOpenFence, type FenceToken } from './markdownBlocks';

export const REVEAL_FIRST_WINDOW_MS = 30;
export const REVEAL_PAUSE_MS = 300;
export const REVEAL_MIN_LAG_MS = 80;
export const REVEAL_MAX_LAG_MS = 250;
export const REVEAL_MAX_INTERVAL_MS = 40;
export const REVEAL_MAX_DELTA_CHARS = 600;
export const REVEAL_BLOCK_HISTORY_LIMIT = 16;
export const REVEAL_TAIL_TOLERANCE = 8;

const REVEAL_EMA_ALPHA = 0.32;
const REVEAL_DEFAULT_PER_UNIT_MS = 14;
const REVEAL_MIN_PER_UNIT_MS = 2;
const REVEAL_DELAY_CSS_VAR = '--zcode-reveal-delay';
const REVEAL_MARKER_DELAY_CSS_VAR = '--zcode-reveal-marker-delay';

const CJK_OR_KANA_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;
const FALLBACK_UNIT_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]|[A-Za-z0-9_]+(?:['’-][A-Za-z0-9_]+)*|\s+|[^\s]/gu;
const TAIL_PUNCT_OR_SPACE_RE = /^[\s\p{P}\p{S}]*$/u;
const SKIP_SUBTREE_TAGS = new Set(['pre', 'svg', 'math', 'script', 'style']);

export interface HastProperties { [key: string]: unknown; className?: string | string[]; style?: string }
export interface HastTextNode { type: 'text'; value: string }
export interface HastElementNode { type: 'element'; tagName: string; properties?: HastProperties; children: HastNode[] }
export interface HastRootNode { type: 'root'; children: HastNode[] }
export type HastNode = HastRootNode | HastElementNode | HastTextNode | { type: string; value?: string; children?: HastNode[] };
export interface RevealUnit { readonly text: string; readonly startOffset: number; readonly endOffset: number; readonly revealable: boolean }
export interface AdaptiveClockState { lastFrameAtMs: number | null; emaPerUnitMs: number; nextRevealAtMs: number }
export interface AdaptiveWavePlan { readonly lagMs: number; readonly intervalMs: number; readonly delaysMs: readonly number[] }
export interface StreamingRevealPluginOptions { readonly blockKey?: string }
export interface StreamingRevealSession {
  readonly pluginName: string;
  readonly plugin: (options?: StreamingRevealPluginOptions) => (tree: HastRootNode) => void;
  beginFrame(content: string, nowMs?: number): boolean;
  getCommittedHistorySize(): number;
  reset(): void;
}

interface IntlWordSegmenter { segment(input: string): Iterable<{ readonly segment: string }> }
interface BlockFrameCache { readonly frameId: number; readonly plainText: string; readonly revealFrom: number | null; readonly delaysMs: readonly number[] }

let cachedWordSegmenter: IntlWordSegmenter | null | undefined;
let nextPluginInstanceId = 1;

function getWordSegmenter(): IntlWordSegmenter | null {
  if (cachedWordSegmenter !== undefined) return cachedWordSegmenter;
  const intlAny = typeof Intl !== 'undefined'
    ? (Intl as unknown as { Segmenter?: new (locales?: string | string[], opts?: { granularity: 'word' }) => IntlWordSegmenter })
    : undefined;
  if (intlAny && typeof intlAny.Segmenter === 'function') {
    try {
      cachedWordSegmenter = new intlAny.Segmenter(undefined, { granularity: 'word' });
      return cachedWordSegmenter;
    } catch {
      cachedWordSegmenter = null;
      return null;
    }
  }
  cachedWordSegmenter = null;
  return null;
}

export function hasUnclosedCodeFence(raw: string): boolean {
  let activeFence: FenceToken | null = null;
  for (const line of raw.replace(/\r\n?/g, '\n').split('\n')) {
    const trimmed = line.trimStart();
    if (!activeFence) activeFence = matchOpenFence(trimmed);
    else if (isClosingFence(trimmed, activeFence.char, activeFence.len)) activeFence = null;
  }
  return activeFence !== null;
}

export function segmentRevealUnits(text: string, baseOffset = 0, useFallbackRegex = false): RevealUnit[] {
  if (!text) return [];
  const units: RevealUnit[] = [];
  let cursor = baseOffset;
  const pushSegment = (segmentText: string): void => {
    if (!segmentText) return;
    if (/^\s+$/.test(segmentText)) {
      units.push({ text: segmentText, startOffset: cursor, endOffset: cursor + segmentText.length, revealable: false });
      cursor += segmentText.length;
      return;
    }
    if (CJK_OR_KANA_RE.test(segmentText)) {
      for (const ch of segmentText) {
        const end = cursor + ch.length;
        units.push({ text: ch, startOffset: cursor, endOffset: end, revealable: !/^\s+$/.test(ch) });
        cursor = end;
      }
      return;
    }
    units.push({ text: segmentText, startOffset: cursor, endOffset: cursor + segmentText.length, revealable: true });
    cursor += segmentText.length;
  };

  const segmenter = useFallbackRegex ? null : getWordSegmenter();
  if (segmenter) {
    for (const part of segmenter.segment(text)) pushSegment(part.segment);
    return units;
  }
  FALLBACK_UNIT_RE.lastIndex = 0;
  let match: RegExpExecArray | null = FALLBACK_UNIT_RE.exec(text);
  while (match !== null) {
    pushSegment(match[0]);
    match = FALLBACK_UNIT_RE.exec(text);
  }
  return units;
}

export function createAdaptiveClock(): AdaptiveClockState {
  return { lastFrameAtMs: null, emaPerUnitMs: REVEAL_DEFAULT_PER_UNIT_MS, nextRevealAtMs: 0 };
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

export function planAdaptiveRevealWave(clock: AdaptiveClockState, unitCount: number, nowMs: number): AdaptiveWavePlan {
  if (unitCount <= 0) return { lagMs: REVEAL_MIN_LAG_MS, intervalMs: 0, delaysMs: [] };

  const rawGap = clock.lastFrameAtMs === null ? REVEAL_FIRST_WINDOW_MS : Math.max(0, nowMs - clock.lastFrameAtMs);
  if (clock.lastFrameAtMs !== null && rawGap > 0 && rawGap <= REVEAL_PAUSE_MS) {
    const sample = clamp(rawGap / unitCount, REVEAL_MIN_PER_UNIT_MS, REVEAL_MAX_INTERVAL_MS);
    clock.emaPerUnitMs = REVEAL_EMA_ALPHA * sample + (1 - REVEAL_EMA_ALPHA) * clock.emaPerUnitMs;
  }

  const effectiveGap = rawGap > REVEAL_PAUSE_MS ? REVEAL_FIRST_WINDOW_MS : Math.max(rawGap, REVEAL_FIRST_WINDOW_MS);
  const lagMs = clamp(Math.max(6 * clock.emaPerUnitMs, 1.5 * effectiveGap), REVEAL_MIN_LAG_MS, REVEAL_MAX_LAG_MS);
  const horizonMs = nowMs + lagMs;
  const startAtMs =
    clock.lastFrameAtMs === null || rawGap > REVEAL_PAUSE_MS
      ? nowMs
      : clamp(Math.max(nowMs, clock.nextRevealAtMs), nowMs, horizonMs);

  const availableMs = Math.max(0, horizonMs - startAtMs);
  const intervalMs = Math.min(REVEAL_MAX_INTERVAL_MS, unitCount > 1 ? availableMs / unitCount : 0);
  const baseDelay = Math.max(0, startAtMs - nowMs);
  const delaysMs: number[] = new Array(unitCount);
  for (let i = 0; i < unitCount; i += 1) {
    delaysMs[i] = Math.round(Math.min(lagMs, baseDelay + i * intervalMs));
  }

  clock.nextRevealAtMs = Math.min(horizonMs, startAtMs + unitCount * intervalMs);
  clock.lastFrameAtMs = nowMs;
  return { lagMs, intervalMs, delaysMs };
}

export function evaluateMessageRevealTransition(
  prevContent: string | null,
  nextContent: string,
): { readonly shouldReveal: boolean; readonly isAppend: boolean } {
  if (!nextContent) return { shouldReveal: false, isAppend: false };
  if (prevContent === null) return { shouldReveal: nextContent.length <= REVEAL_MAX_DELTA_CHARS, isAppend: true };
  if (nextContent === prevContent) return { shouldReveal: false, isAppend: false };
  const delta = nextContent.length - prevContent.length;
  return nextContent.startsWith(prevContent) && delta > 0 && delta <= REVEAL_MAX_DELTA_CHARS
    ? { shouldReveal: true, isAppend: true }
    : { shouldReveal: false, isAppend: false };
}

export function computeBlockRevealStartOffset(prevBlockText: string | undefined, nextBlockText: string): number | null {
  if (!nextBlockText) return null;
  if (prevBlockText === undefined) return nextBlockText.length <= REVEAL_MAX_DELTA_CHARS ? 0 : null;
  if (nextBlockText === prevBlockText) return nextBlockText.length;

  let lcp = 0;
  const maxPrefix = Math.min(prevBlockText.length, nextBlockText.length);
  while (lcp < maxPrefix && prevBlockText[lcp] === nextBlockText[lcp]) lcp += 1;
  const prevTail = prevBlockText.slice(lcp);
  if (prevTail.length > REVEAL_TAIL_TOLERANCE) return null;
  if (prevTail.length > 0 && !TAIL_PUNCT_OR_SPACE_RE.test(prevTail)) return null;
  const delta = nextBlockText.length - lcp;
  if (delta <= 0) return nextBlockText.length;
  return delta <= REVEAL_MAX_DELTA_CHARS ? lcp : null;
}

function isSkippedElement(el: HastElementNode): boolean {
  if (SKIP_SUBTREE_TAGS.has(el.tagName)) return true;
  if (!el.properties?.className) return false;
  const cls = Array.isArray(el.properties.className) ? el.properties.className : String(el.properties.className).split(/\s+/);
  return cls.some((c) => c === 'math-inline' || c === 'math-display' || c === 'language-math' || c === 'katex');
}

function extractHastText(node: HastNode): string {
  if (node.type === 'text') return (node as HastTextNode).value ?? '';
  if ('children' in node && Array.isArray(node.children)) {
    let out = '';
    for (const child of node.children) out += extractHastText(child);
    return out;
  }
  return '';
}

function appendCssVar(existingStyle: unknown, cssVar: string, value: string): string {
  const decl = `${cssVar}: ${value}`;
  if (typeof existingStyle !== 'string' || !existingStyle.trim()) return decl;
  const trimmed = existingStyle.trim();
  return trimmed.endsWith(';') ? `${trimmed} ${decl}` : `${trimmed}; ${decl}`;
}

function countRevealUnits(node: HastNode, offset: number, inSkip: boolean, revealFrom: number): [number, number] {
  if (node.type === 'text') {
    const val = (node as HastTextNode).value ?? '';
    let count = 0;
    if (!inSkip && offset + val.length > revealFrom) {
      const start = Math.max(0, revealFrom - offset);
      for (const u of segmentRevealUnits(val.slice(start), offset + start)) if (u.revealable) count += 1;
    }
    return [offset + val.length, count];
  }
  if (node.type === 'element') {
    const el = node as HastElementNode;
    const skip = inSkip || isSkippedElement(el);
    if (!skip && el.tagName === 'code') {
      const len = extractHastText(el).length;
      return [offset + len, len > 0 && offset + len > revealFrom ? 1 : 0];
    }
    let cur = offset;
    let total = 0;
    for (const child of el.children) {
      const [nextOff, c] = countRevealUnits(child, cur, skip, revealFrom);
      cur = nextOff;
      total += c;
    }
    return [cur, total];
  }
  if ('children' in node && Array.isArray(node.children)) {
    let cur = offset;
    let total = 0;
    for (const child of node.children) {
      const [nextOff, c] = countRevealUnits(child, cur, inSkip, revealFrom);
      cur = nextOff;
      total += c;
    }
    return [cur, total];
  }
  return [offset, 0];
}

function applyRevealSpans(tree: HastRootNode, revealFrom: number, delaysMs: readonly number[]): void {
  let unitCursor = 0;
  const takeDelay = (): number => { const d = delaysMs[Math.min(unitCursor, delaysMs.length - 1)] ?? 0; unitCursor += 1; return d; };
  const liStack: Array<{ firstDelay: number | null }> = [];
  const markLi = (delay: number): void => {
    for (let i = liStack.length - 1; i >= 0; i -= 1) if (liStack[i].firstDelay === null) liStack[i].firstDelay = delay;
  };

  const walk = (node: HastNode, offset: number, inSkip: boolean): number => {
    if (node.type === 'element') {
      const el = node as HastElementNode;
      const skip = inSkip || isSkippedElement(el);
      if (!skip && el.tagName === 'code') {
        const len = extractHastText(el).length;
        if (len > 0 && offset + len > revealFrom) {
          const d = takeDelay();
          markLi(d);
          el.properties = { ...(el.properties ?? {}), 'data-zcode-reveal': '', style: appendCssVar(el.properties?.style, REVEAL_DELAY_CSS_VAR, `${d}ms`) };
        }
        return offset + len;
      }
      const liHasCommittedContent =
        !skip && el.tagName === 'li'
          ? extractHastText(el).slice(0, Math.max(0, revealFrom - offset)).trim().length > 0
          : false;
      const liEntry =
        !skip && el.tagName === 'li' && !liHasCommittedContent
          ? { firstDelay: null as number | null }
          : null;
      if (liEntry) liStack.push(liEntry);

      let cur = offset;
      const nextChildren: HastNode[] = [];
      for (const child of el.children) {
        if (child.type === 'text') {
          const val = (child as HastTextNode).value ?? '';
          if (skip || cur + val.length <= revealFrom) { nextChildren.push(child); cur += val.length; continue; }
          const splitAt = Math.max(0, revealFrom - cur);
          if (splitAt > 0) nextChildren.push({ type: 'text', value: val.slice(0, splitAt) });
          for (const u of segmentRevealUnits(val.slice(splitAt), cur + splitAt)) {
            if (!u.revealable) nextChildren.push({ type: 'text', value: u.text });
            else {
              const d = takeDelay();
              markLi(d);
              nextChildren.push({ type: 'element', tagName: 'span', properties: { 'data-zcode-reveal': '', style: `${REVEAL_DELAY_CSS_VAR}: ${d}ms` }, children: [{ type: 'text', value: u.text }] });
            }
          }
          cur += val.length;
        } else {
          cur = walk(child, cur, skip);
          nextChildren.push(child);
        }
      }
      el.children = nextChildren;
      if (liEntry) {
        liStack.pop();
        if (liEntry.firstDelay !== null) {
          el.properties = { ...(el.properties ?? {}), 'data-zcode-reveal-marker': '', style: appendCssVar(el.properties?.style, REVEAL_MARKER_DELAY_CSS_VAR, `${liEntry.firstDelay}ms`) };
        }
      }
      return cur;
    }
    if ('children' in node && Array.isArray(node.children)) {
      let cur = offset;
      for (const child of node.children) cur = walk(child, cur, inSkip);
      return cur;
    }
    return node.type === 'text' ? offset + ((node as HastTextNode).value?.length ?? 0) : offset;
  };
  walk(tree, 0, false);
}

export function createStreamingRevealSession(nowProvider: () => number = () => Date.now()): StreamingRevealSession {
  const pluginName = `streamingRevealRehypePlugin$${nextPluginInstanceId}`;
  nextPluginInstanceId += 1;

  const clock = createAdaptiveClock();
  const committedBlocks = new Map<string, string>();
  const frameBlockCache = new Map<string, BlockFrameCache>();
  let lastMessageContent: string | null = null;
  let frameId = 0;
  let frameAllowsReveal = false;

  const recordBlock = (key: string, text: string): void => {
    if (committedBlocks.has(key)) committedBlocks.delete(key);
    committedBlocks.set(key, text);
    while (committedBlocks.size > REVEAL_BLOCK_HISTORY_LIMIT) {
      const oldest = committedBlocks.keys().next().value;
      if (oldest === undefined) break;
      committedBlocks.delete(oldest);
    }
  };

  const beginFrame = (content: string, nowMs?: number): boolean => {
    if (content === lastMessageContent) return frameAllowsReveal;
    const decision = evaluateMessageRevealTransition(lastMessageContent, content);
    lastMessageContent = content;
    frameId += 1;
    frameBlockCache.clear();
    frameAllowsReveal = decision.shouldReveal;
    if (!decision.shouldReveal && nowMs !== undefined) {
      clock.lastFrameAtMs = nowMs;
      clock.nextRevealAtMs = nowMs;
    }
    return frameAllowsReveal;
  };

  const plugin = function streamingRevealPlugin(options?: StreamingRevealPluginOptions) {
    const blockKey = options?.blockKey ?? 'default';
    return (tree: HastRootNode) => {
      const plainText = extractHastText(tree);
      if (!plainText) return;
      let cached = frameBlockCache.get(blockKey);
      if (!cached || cached.frameId !== frameId || cached.plainText !== plainText) {
        const revealFrom = frameAllowsReveal
          ? computeBlockRevealStartOffset(committedBlocks.get(blockKey), plainText)
          : null;
        recordBlock(blockKey, plainText);
        const unitCount = revealFrom !== null && revealFrom < plainText.length ? countRevealUnits(tree, 0, false, revealFrom)[1] : 0;
        const delaysMs = unitCount > 0 ? planAdaptiveRevealWave(clock, unitCount, nowProvider()).delaysMs : [];
        cached = { frameId, plainText, revealFrom, delaysMs };
        frameBlockCache.set(blockKey, cached);
      }
      if (cached.revealFrom !== null && cached.delaysMs.length > 0) {
        applyRevealSpans(tree, cached.revealFrom, cached.delaysMs);
      }
    };
  };
  Object.defineProperty(plugin, 'name', { value: pluginName });

  return {
    pluginName,
    plugin,
    beginFrame,
    getCommittedHistorySize: () => committedBlocks.size,
    reset: () => {
      lastMessageContent = null;
      frameId = 0;
      frameAllowsReveal = false;
      committedBlocks.clear();
      frameBlockCache.clear();
      clock.lastFrameAtMs = null;
      clock.emaPerUnitMs = REVEAL_DEFAULT_PER_UNIT_MS;
      clock.nextRevealAtMs = 0;
    },
  };
}
