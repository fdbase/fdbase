/* @tone-ui-primitive */
import * as React from "react";
import { resolveToneTransition, type ToneMotionMode, type ToneTransition } from "./motion-tokens";

export type ToneLocale = "zh" | "en" | (string & {});

const TONE_RTL_PREFIXES = new Set(["ar", "he", "iw", "fa", "ur", "ps", "sd", "ug", "yi"]);

export function isToneZhLocale(locale?: string): boolean {
  if (!locale) return false;
  const lower = locale.trim().toLowerCase();
  return lower === "zh" || lower.startsWith("zh-");
}

export function resolveToneLocaleDirection(locale?: ToneLocale | null): "ltr" | "rtl" {
  if (!locale) return "ltr";
  const base = locale.trim().toLowerCase().split(/[-_]/)[0] ?? "";
  return TONE_RTL_PREFIXES.has(base) ? "rtl" : "ltr";
}

export const ToneLocaleContext = React.createContext<ToneLocale>("zh");

export function useToneLocale(override?: ToneLocale): ToneLocale {
  const ctx = React.useContext(ToneLocaleContext);
  return override ?? ctx;
}

export const useIsomorphicLayoutEffect =
  typeof window !== "undefined" ? React.useLayoutEffect : React.useEffect;

export type ToneHapticKind =
  | "selection"
  | "impact-light"
  | "impact-medium"
  | "success"
  | "warning"
  | "error";

const TONE_HAPTIC_PATTERNS: Record<ToneHapticKind, number | number[]> = {
  selection: 6,
  "impact-light": 10,
  "impact-medium": 18,
  success: [10, 40, 14],
  warning: [16, 45, 16],
  error: [22, 40, 22, 40, 28],
};

export function isToneInstantMotion(): boolean {
  return (
    typeof document !== "undefined" &&
    document.documentElement.getAttribute("data-tone-motion") === "instant"
  );
}

export function isToneMotionReduced(): boolean {
  if (isToneInstantMotion()) return true;
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

export function triggerToneHaptic(kind: ToneHapticKind = "selection"): void {
  if (typeof window === "undefined" || typeof navigator === "undefined") return;
  if (typeof navigator.vibrate !== "function") return;
  if (
    "userActivation" in navigator &&
    navigator.userActivation &&
    !navigator.userActivation.hasBeenActive
  ) {
    return;
  }
  try {
    if (isToneMotionReduced()) return;
    navigator.vibrate(TONE_HAPTIC_PATTERNS[kind] ?? TONE_HAPTIC_PATTERNS.selection);
  } catch {
    // Ignore browser autoplay/permission restrictions on vibration API
  }
}

let toneInstantMotionObserver: MutationObserver | null = null;
const toneInstantMotionListeners = new Set<(instant: boolean) => void>();

function subscribeToneInstantMotion(listener: (instant: boolean) => void): () => void {
  if (typeof document === "undefined") return () => {};
  toneInstantMotionListeners.add(listener);
  if (!toneInstantMotionObserver && typeof MutationObserver !== "undefined") {
    toneInstantMotionObserver = new MutationObserver(() => {
      const next = isToneInstantMotion();
      toneInstantMotionListeners.forEach((fn) => fn(next));
    });
    toneInstantMotionObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-tone-motion"],
    });
  }
  return () => {
    toneInstantMotionListeners.delete(listener);
    if (toneInstantMotionListeners.size === 0 && toneInstantMotionObserver) {
      toneInstantMotionObserver.disconnect();
      toneInstantMotionObserver = null;
    }
  };
}

function subscribeToneInstantMotionStore(onStoreChange: () => void): () => void {
  return subscribeToneInstantMotion(() => onStoreChange());
}

export function useToneInstantMotion(): boolean {
  return React.useSyncExternalStore(
    subscribeToneInstantMotionStore,
    isToneInstantMotion,
    () => false,
  );
}

function subscribePrefersReducedMotion(onStoreChange: () => void): () => void {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return () => {};
  }
  const mq = window.matchMedia("(prefers-reduced-motion: reduce)");
  if (typeof mq.addEventListener === "function") {
    mq.addEventListener("change", onStoreChange);
    return () => mq.removeEventListener("change", onStoreChange);
  }
  mq.addListener(onStoreChange);
  return () => mq.removeListener(onStoreChange);
}

function getPrefersReducedMotionSnapshot(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

export function useToneMotionMode(): ToneMotionMode {
  const prefersReduced = React.useSyncExternalStore(
    subscribePrefersReducedMotion,
    getPrefersReducedMotionSnapshot,
    () => false,
  );
  const instant = useToneInstantMotion();

  if (instant) return "instant";
  if (prefersReduced) return "reduced";
  return "normal";
}

export function useToneMotionTransition<T extends object = ToneTransition>(
  normal: T,
  reducedOverride?: T,
): T {
  const mode = useToneMotionMode();
  return resolveToneTransition(normal, mode, reducedOverride);
}

export function useReducedMotion(): boolean {
  return useToneMotionMode() !== "normal";
}

export function mergeRefs<T>(
  ...refs: ReadonlyArray<React.Ref<T> | undefined | null>
): React.RefCallback<T> {
  return (node: T | null) => {
    for (const ref of refs) {
      if (!ref) continue;
      if (typeof ref === "function") {
        ref(node);
      } else {
        (ref as React.MutableRefObject<T | null>).current = node;
      }
    }
  };
}

export function isImeComposing(e: React.KeyboardEvent<unknown> | KeyboardEvent): boolean {
  const native = "nativeEvent" in e ? e.nativeEvent : e;
  return native.isComposing || e.keyCode === 229;
}

export function isToneEditableTarget(target: EventTarget | null): boolean {
  if (typeof HTMLElement === "undefined" || !(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  if (target.isContentEditable) return true;
  return Boolean(target.closest("[contenteditable='true'], [role='textbox']"));
}

export type ToneGlassTier = "bar" | "floating";
export type ToneGlassSurfaceLevel = ToneGlassTier | "none";

export const ToneGlassTierContext = React.createContext<ToneGlassSurfaceLevel>("none");

export function useToneGlassContext() {
  const tier = React.useContext(ToneGlassTierContext);
  return {
    tier,
    insideGlass: tier !== "none",
    isInsideBar: tier === "bar",
    isInsideFloating: tier === "floating",
  };
}

export function ToneGlassSurfaceProvider({
  tier = "floating",
  children,
}: {
  tier?: ToneGlassSurfaceLevel;
  children: React.ReactNode;
}) {
  return <ToneGlassTierContext.Provider value={tier}>{children}</ToneGlassTierContext.Provider>;
}

/* ==========================================================================
 * Single-Element GPU-Compositor-Thread WAAPI Liquid Pill Controller
 * (Dual-spring droplet physics from Tone UI v1.3: 0 Layout, 0 Paint during flight)
 * ========================================================================== */

export interface TonePillScrubItem<T extends string> {
  value: T;
  disabled?: boolean;
}

export interface ToneLiquidPillOptions<T extends string> {
  items: ReadonlyArray<TonePillScrubItem<T>>;
  activeValue: T | undefined;
  enabled: boolean;
  hostRef: React.RefObject<HTMLElement | null>;
  itemRefs: React.RefObject<Array<HTMLElement | null>>;
  onSelect: (value: T) => void;
  commitOnRelease?: boolean;
  thresholdPx?: number;
}

export interface ToneLiquidPillResult<T extends string> {
  pillRef: React.RefObject<HTMLSpanElement | null>;
  ready: boolean;
  previewValue: T | undefined;
  shouldSuppressClick: () => boolean;
  onPointerDownItem: (e: React.PointerEvent<HTMLElement>, value: T) => void;
}

interface PillSlotRect {
  left: number;
  top: number;
  width: number;
  height: number;
  center: number;
}

interface PillFlightSample {
  t: number;
  l: number;
  r: number;
  vl: number;
  vr: number;
  h: number;
  vh: number;
}

interface PillFlightState {
  startTime: number;
  duration: number;
  tl: number;
  tr: number;
  tcy: number;
  th: number;
  samples: PillFlightSample[];
}

function rubberBandOffset(offset: number, limit = 14, elastic = 0.28): number {
  const abs = Math.abs(offset);
  if (abs <= limit || limit <= 0) return offset;
  const over = abs - limit;
  return Math.sign(offset) * (limit + (over * elastic * limit) / (over * elastic + limit));
}

function solveLiquidFlight(
  from: { l: number; r: number; vl: number; vr: number; h: number; vh: number },
  to: { tl: number; tr: number; th: number },
  takeoffLift: boolean,
): { duration: number; samples: PillFlightSample[] } {
  const LEAD = { k: 640, c: 27, m: 0.72 };
  const TRAIL = { k: 265, c: 22, m: 0.86 };
  const HEIGHT = { k: 500, c: 24, m: 0.75 };

  const oldCenter = (from.l + from.r) * 0.5;
  const newCenter = (to.tl + to.tr) * 0.5;
  const dir = newCenter >= oldCenter ? 1 : -1;
  const targetW = Math.max(to.th, to.tr - to.tl);
  const travelDist = Math.abs(newCenter - oldCenter);

  let l = from.l;
  let r = from.r;
  let vl = from.vl;
  let vr = from.vr;
  let h = from.h;
  let vh = from.vh + (takeoffLift && travelDist > 4 ? 72 : 0);

  const stepSec = 0.004;
  const maxMs = 420;
  const minMs = travelDist > 4 ? 260 : 180;
  const raw: PillFlightSample[] = [{ t: 0, l, r, vl, vr, h, vh }];

  const leftSpr = dir >= 0 ? TRAIL : LEAD;
  const rightSpr = dir >= 0 ? LEAD : TRAIL;
  let elapsedMs = 0;

  while (elapsedMs < maxMs) {
    elapsedMs += stepSec * 1000;
    const currW = Math.max(to.th * 0.85, r - l);
    const stretchRatio = currW / targetW;
    const volDelta = Math.max(-3.2, Math.min(5.2, (1 - stretchRatio) * 10.5));
    const targetH = to.th + volDelta;

    const al = (-leftSpr.k * (l - to.tl) - leftSpr.c * vl) / leftSpr.m;
    const ar = (-rightSpr.k * (r - to.tr) - rightSpr.c * vr) / rightSpr.m;
    vl += al * stepSec;
    l += vl * stepSec;
    vr += ar * stepSec;
    r += vr * stepSec;

    if (r - l < to.th * 0.85) {
      const mid = (l + r) * 0.5;
      l = mid - to.th * 0.425;
      r = mid + to.th * 0.425;
    }

    const ah = (-HEIGHT.k * (h - targetH) - HEIGHT.c * vh) / HEIGHT.m;
    vh += ah * stepSec;
    h += vh * stepSec;

    raw.push({ t: elapsedMs, l, r, vl, vr, h, vh });

    if (
      elapsedMs >= minMs &&
      Math.abs(l - to.tl) < 0.2 &&
      Math.abs(r - to.tr) < 0.2 &&
      Math.abs(vl) < 2 &&
      Math.abs(vr) < 2 &&
      Math.abs(h - to.th) < 0.15 &&
      Math.abs(vh) < 1.5
    ) {
      break;
    }
  }

  const duration = Math.max(minMs, Math.round(elapsedMs));
  const frameCount = 36;
  const samples: PillFlightSample[] = [];
  for (let i = 0; i < frameCount; i += 1) {
    const idx = Math.min(raw.length - 1, Math.round((i / frameCount) * (raw.length - 1)));
    const s = raw[idx]!;
    samples.push({ ...s, t: (i / frameCount) * duration });
  }
  samples.push({
    t: duration,
    l: to.tl,
    r: to.tr,
    vl: 0,
    vr: 0,
    h: to.th,
    vh: 0,
  });

  return { duration, samples };
}

function interpolateFlightAt(flight: PillFlightState, now: number) {
  const elapsed = Math.max(0, Math.min(flight.duration, now - flight.startTime));
  const samples = flight.samples;
  if (samples.length === 0 || elapsed >= flight.duration) {
    return {
      l: flight.tl,
      r: flight.tr,
      vl: 0,
      vr: 0,
      h: flight.th,
      vh: 0,
    };
  }
  const frac = (elapsed / flight.duration) * (samples.length - 1);
  const i0 = Math.floor(frac);
  const i1 = Math.min(samples.length - 1, i0 + 1);
  const alpha = frac - i0;
  const a = samples[i0]!;
  const b = samples[i1]!;
  return {
    l: a.l + (b.l - a.l) * alpha,
    r: a.r + (b.r - a.r) * alpha,
    vl: a.vl + (b.vl - a.vl) * alpha,
    vr: a.vr + (b.vr - a.vr) * alpha,
    h: a.h + (b.h - a.h) * alpha,
    vh: a.vh + (b.vh - a.vh) * alpha,
  };
}

function pulseDestinationLabel(el: HTMLElement | null, delayMs: number): void {
  if (!el || typeof el.animate !== "function") return;
  const label = el.querySelector<HTMLElement>("[data-tone-pill-label]");
  if (!label || typeof label.animate !== "function") return;
  try {
    label.animate(
      [{ transform: "scale(1)" }, { transform: "scale(1.032)" }, { transform: "scale(1)" }],
      {
        delay: delayMs,
        duration: 220,
        easing: "cubic-bezier(0.22, 1, 0.36, 1)",
        fill: "none",
      },
    );
  } catch {
    // Ignore without WAAPI support
  }
}

export function useToneLiquidPill<T extends string>({
  items,
  activeValue,
  enabled,
  hostRef,
  itemRefs,
  onSelect,
  commitOnRelease = false,
  thresholdPx = 6,
}: ToneLiquidPillOptions<T>): ToneLiquidPillResult<T> {
  const pillRef = React.useRef<HTMLSpanElement | null>(null);
  const [ready, setReady] = React.useState(false);
  const [previewValue, setPreviewValue] = React.useState<T | undefined>(undefined);

  const itemsRef = React.useRef(items);
  itemsRef.current = items;
  const activeValueRef = React.useRef(activeValue);
  activeValueRef.current = activeValue;
  const enabledRef = React.useRef(enabled);
  enabledRef.current = enabled;
  const onSelectRef = React.useRef(onSelect);
  onSelectRef.current = onSelect;
  const commitOnReleaseRef = React.useRef(commitOnRelease);
  commitOnReleaseRef.current = commitOnRelease;

  const suppressClickUntilRef = React.useRef(0);
  const mountedRef = React.useRef(true);
  const draggingRef = React.useRef(false);
  const hasMeasuredRef = React.useRef(false);
  const pendingTargetRef = React.useRef<T | undefined>(undefined);

  const pillAnimRef = React.useRef<Animation | null>(null);
  const flightRef = React.useRef<PillFlightState | null>(null);

  const restRef = React.useRef({ l: 0, r: 0, cy: 0, h: 0 });

  const dragRafRef = React.useRef<number | null>(null);
  const dragLastFrameRef = React.useRef(0);
  const dragStateRef = React.useRef({
    l: 0,
    r: 0,
    vl: 0,
    vr: 0,
    h: 0,
    vh: 0,
    cy: 0,
    baseW: 0,
    baseH: 0,
  });

  const dragRef = React.useRef<{
    active: boolean;
    moved: boolean;
    pointerId: number;
    startX: number;
    startY: number;
    lastX: number;
    lastTime: number;
    smoothVel: number;
    hostLeft: number;
    minL: number;
    maxR: number;
    dragCenterX: number;
    dragW: number;
    slots: Array<PillSlotRect & { value: T; el: HTMLElement }>;
    lastEmitted: T | undefined;
    cleanup: (() => void) | null;
  }>({
    active: false,
    moved: false,
    pointerId: -1,
    startX: 0,
    startY: 0,
    lastX: 0,
    lastTime: 0,
    smoothVel: 0,
    hostLeft: 0,
    minL: 0,
    maxR: 0,
    dragCenterX: 0,
    dragW: 0,
    slots: [],
    lastEmitted: undefined,
    cleanup: null,
  });

  const cancelAnimations = React.useCallback(() => {
    if (pillAnimRef.current) {
      pillAnimRef.current.cancel();
      pillAnimRef.current = null;
    }
    flightRef.current = null;
  }, []);

  const stopDragLoop = React.useCallback(() => {
    if (dragRafRef.current !== null && typeof window !== "undefined") {
      window.cancelAnimationFrame(dragRafRef.current);
      dragRafRef.current = null;
    }
  }, []);

  const getLiveState = React.useCallback(() => {
    if (draggingRef.current) {
      const ds = dragStateRef.current;
      return { l: ds.l, r: ds.r, vl: ds.vl, vr: ds.vr, h: ds.h, vh: ds.vh };
    }
    const flight = flightRef.current;
    if (flight && typeof performance !== "undefined") {
      const now = performance.now();
      if (now < flight.startTime + flight.duration) {
        return interpolateFlightAt(flight, now);
      }
    }
    const rest = restRef.current;
    return { l: rest.l, r: rest.r, vl: 0, vr: 0, h: rest.h, vh: 0 };
  }, []);

  const measureSlot = React.useCallback(
    (targetValue: T | undefined): (PillSlotRect & { el: HTMLElement }) | null => {
      const host = hostRef.current;
      if (!host || targetValue === undefined) return null;
      const idx = itemsRef.current.findIndex((it) => it.value === targetValue);
      if (idx < 0) return null;
      const el = itemRefs.current[idx];
      if (!el) return null;
      const hostRect = host.getBoundingClientRect();
      const elRect = el.getBoundingClientRect();
      if (elRect.width <= 0 || elRect.height <= 0) return null;
      return {
        el,
        left: elRect.left - hostRect.left + host.scrollLeft,
        top: elRect.top - hostRect.top + host.scrollTop,
        width: elRect.width,
        height: elRect.height,
        center: elRect.left - hostRect.left + host.scrollLeft + elRect.width / 2,
      };
    },
    [hostRef, itemRefs],
  );

  const commitRestingBox = React.useCallback((slot: PillSlotRect) => {
    const pill = pillRef.current;
    if (!pill) return;
    const w = Math.max(slot.height, slot.width);
    const cy = slot.top + slot.height * 0.5;
    restRef.current = {
      l: slot.left,
      r: slot.left + slot.width,
      cy,
      h: slot.height,
    };
    pill.style.opacity = "1";
    pill.style.width = `${w.toFixed(2)}px`;
    pill.style.height = `${slot.height.toFixed(2)}px`;
    pill.style.transformOrigin = "0 50%";
    pill.style.transform = `translate3d(${slot.left.toFixed(2)}px, ${slot.top.toFixed(2)}px, 0)`;
  }, []);

  const launchFlight = React.useCallback(
    (
      from: { l: number; r: number; vl: number; vr: number; h: number; vh: number },
      target: PillSlotRect & { el?: HTMLElement | null },
      options?: { takeoffLift?: boolean },
    ) => {
      const pill = pillRef.current;
      if (!pill) return;

      cancelAnimations();
      commitRestingBox(target);

      if (!enabledRef.current || typeof pill.animate !== "function") {
        return;
      }

      const tl = target.left;
      const tr = target.left + target.width;
      const targetW = Math.max(target.height, target.width);
      const targetH = target.height;
      const ty = target.top;
      const tcy = target.top + target.height * 0.5;

      const { duration, samples } = solveLiquidFlight(
        from,
        { tl, tr, th: targetH },
        options?.takeoffLift ?? true,
      );

      const pillFrames: Keyframe[] = [];
      for (let i = 0; i < samples.length; i += 1) {
        const s = samples[i]!;
        const w = Math.max(targetH * 0.85, s.r - s.l);
        const sx = w / targetW;
        const sy = s.h / targetH;
        pillFrames.push({
          transform: `translate3d(${s.l.toFixed(2)}px, ${ty.toFixed(2)}px, 0) scale3d(${sx.toFixed(4)}, ${sy.toFixed(4)}, 1)`,
        });
      }

      const startTime = typeof performance !== "undefined" ? performance.now() : Date.now();
      flightRef.current = { startTime, duration, tl, tr, tcy, th: targetH, samples };

      try {
        const anim = pill.animate(pillFrames, {
          duration,
          easing: "linear",
          fill: "none",
        });
        pillAnimRef.current = anim;
        anim.onfinish = () => {
          if (pillAnimRef.current === anim) {
            pillAnimRef.current = null;
            flightRef.current = null;
          }
        };
      } catch {
        flightRef.current = null;
      }

      if (target.el && Math.abs((from.l + from.r) * 0.5 - target.center) > 8) {
        pulseDestinationLabel(target.el, Math.round(duration * 0.28));
      }
    },
    [cancelAnimations, commitRestingBox],
  );

  const launchPressLift = React.useCallback(
    (slot: PillSlotRect) => {
      const pill = pillRef.current;
      if (!pill || !enabledRef.current || typeof pill.animate !== "function") return;
      cancelAnimations();
      commitRestingBox(slot);
      const ty = slot.top;
      const tx = slot.left;
      try {
        const anim = pill.animate(
          [
            {
              transform: `translate3d(${tx.toFixed(2)}px, ${ty.toFixed(2)}px, 0) scale3d(1, 1, 1)`,
            },
            {
              transform: `translate3d(${(tx - slot.width * 0.015).toFixed(2)}px, ${ty.toFixed(2)}px, 0) scale3d(1.03, 1.13, 1)`,
            },
          ],
          {
            duration: 130,
            easing: "cubic-bezier(0.22, 1, 0.36, 1)",
            fill: "forwards",
          },
        );
        pillAnimRef.current = anim;
      } catch {
        // Ignore without WAAPI
      }
    },
    [cancelAnimations, commitRestingBox],
  );

  const syncToTarget = React.useCallback(
    (targetVal: T | undefined, instant = false) => {
      const slot = measureSlot(targetVal);
      if (!slot) {
        if (targetVal === undefined && pillRef.current) {
          cancelAnimations();
          pillRef.current.style.opacity = "0";
          restRef.current.h = 0;
        }
        return;
      }

      if (instant || !hasMeasuredRef.current || !enabledRef.current) {
        hasMeasuredRef.current = true;
        cancelAnimations();
        commitRestingBox(slot);
        setReady(true);
        return;
      }

      setReady(true);
      const rest = restRef.current;
      const alreadyHeadingThere =
        Math.abs(rest.l - slot.left) < 1 &&
        Math.abs(rest.r - (slot.left + slot.width)) < 1 &&
        Math.abs(rest.h - slot.height) < 1;

      if (alreadyHeadingThere) {
        return;
      }

      const live = getLiveState();
      launchFlight(live, slot, { takeoffLift: true });
    },
    [cancelAnimations, commitRestingBox, getLiveState, launchFlight, measureSlot],
  );

  React.useEffect(() => {
    if (draggingRef.current) return;
    pendingTargetRef.current = undefined;
    syncToTarget(activeValue, !hasMeasuredRef.current);
  }, [activeValue, syncToTarget]);

  // Re-measure when labels change (e.g., zh <-> en locale switch) or viewport resizes
  React.useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const onResize = () => {
      if (draggingRef.current) return;
      const target = pendingTargetRef.current ?? activeValueRef.current;
      const activeFlight =
        flightRef.current !== null &&
        typeof performance !== "undefined" &&
        performance.now() < flightRef.current.startTime + flightRef.current.duration;
      syncToTarget(target, !activeFlight);
    };
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(onResize) : null;
    ro?.observe(host);
    window.addEventListener("resize", onResize, { passive: true });
    let active = true;
    if (typeof document !== "undefined" && document.fonts?.ready) {
      void document.fonts.ready.then(() => {
        if (active) onResize();
      });
    }
    return () => {
      active = false;
      ro?.disconnect();
      window.removeEventListener("resize", onResize);
    };
  }, [hostRef, items, syncToTarget]);

  const detachDrag = React.useCallback(() => {
    const cleanup = dragRef.current.cleanup;
    dragRef.current.cleanup = null;
    if (cleanup) cleanup();
  }, []);

  React.useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      detachDrag();
      stopDragLoop();
      cancelAnimations();
    };
  }, [cancelAnimations, detachDrag, stopDragLoop]);

  const shouldSuppressClick = React.useCallback(
    () => Date.now() < suppressClickUntilRef.current,
    [],
  );

  const startDragLoop = React.useCallback(() => {
    if (dragRafRef.current !== null || typeof window === "undefined" || !mountedRef.current) return;
    dragLastFrameRef.current = performance.now();

    const LEAD = { k: 640, c: 27, m: 0.72 };
    const TRAIL = { k: 265, c: 22, m: 0.86 };
    const HEIGHT = { k: 500, c: 24, m: 0.75 };

    const tick = (now: number) => {
      if (!mountedRef.current || !draggingRef.current) {
        dragRafRef.current = null;
        return;
      }
      const dt = Math.min(0.032, Math.max(0.001, (now - dragLastFrameRef.current) / 1000));
      dragLastFrameRef.current = now;
      const ds = dragStateRef.current;
      const d = dragRef.current;
      const vel = d.smoothVel;
      const speedNorm = Math.min(1, Math.abs(vel) / 1400);
      const targetH = ds.baseH + 7 - speedNorm * 2.5;
      const elasticExtra = Math.min(24, Math.abs(vel) * 0.016);

      let dragTargetL = d.dragCenterX - d.dragW / 2;
      let dragTargetR = d.dragCenterX + d.dragW / 2;
      if (vel > 20) {
        dragTargetR += elasticExtra * 0.45;
        dragTargetL -= elasticExtra * 0.55;
      } else if (vel < -20) {
        dragTargetL -= elasticExtra * 0.45;
        dragTargetR += elasticExtra * 0.55;
      }
      if (dragTargetL < d.minL) {
        dragTargetL = d.minL - rubberBandOffset(d.minL - dragTargetL, 18, 0.34);
      }
      if (dragTargetR > d.maxR) {
        dragTargetR = d.maxR + rubberBandOffset(dragTargetR - d.maxR, 18, 0.34);
      }

      const leftSpr = vel >= 0 ? TRAIL : LEAD;
      const rightSpr = vel >= 0 ? LEAD : TRAIL;
      const subSteps = Math.max(2, Math.ceil(dt / 0.008));
      const h = dt / subSteps;

      for (let i = 0; i < subSteps; i += 1) {
        const al = (-leftSpr.k * (ds.l - dragTargetL) - leftSpr.c * ds.vl) / leftSpr.m;
        const ar = (-rightSpr.k * (ds.r - dragTargetR) - rightSpr.c * ds.vr) / rightSpr.m;
        ds.vl += al * h;
        ds.l += ds.vl * h;
        ds.vr += ar * h;
        ds.r += ds.vr * h;
        if (ds.r - ds.l < ds.baseH * 0.85) {
          const mid = (ds.l + ds.r) * 0.5;
          ds.l = mid - ds.baseH * 0.425;
          ds.r = mid + ds.baseH * 0.425;
        }
        const ah = (-HEIGHT.k * (ds.h - targetH) - HEIGHT.c * ds.vh) / HEIGHT.m;
        ds.vh += ah * h;
        ds.h += ds.vh * h;
      }

      const pill = pillRef.current;
      if (pill && ds.baseW > 0 && ds.baseH > 0) {
        const w = Math.max(ds.baseH * 0.85, ds.r - ds.l);
        const sx = w / ds.baseW;
        const sy = ds.h / ds.baseH;
        const ty = ds.cy - ds.baseH * 0.5;
        pill.style.transform = `translate3d(${ds.l.toFixed(2)}px, ${ty.toFixed(2)}px, 0) scale3d(${sx.toFixed(4)}, ${sy.toFixed(4)}, 1)`;
      }

      dragRafRef.current = window.requestAnimationFrame(tick);
    };

    dragRafRef.current = window.requestAnimationFrame(tick);
  }, []);

  const onPointerDownItem = React.useCallback(
    (e: React.PointerEvent<HTMLElement>, itemValue: T) => {
      if (e.button !== 0 || typeof window === "undefined") return;
      const host = hostRef.current;
      if (!host) return;

      detachDrag();
      stopDragLoop();
      if (!enabledRef.current) return;

      const hostRect = host.getBoundingClientRect();
      if (hostRect.width <= 0) return;

      const slots: Array<PillSlotRect & { value: T; el: HTMLElement }> = [];
      itemsRef.current.forEach((it, idx) => {
        if (it.disabled) return;
        const el = itemRefs.current[idx];
        if (!el) return;
        const r = el.getBoundingClientRect();
        const left = r.left - hostRect.left + host.scrollLeft;
        slots.push({
          value: it.value,
          el,
          left,
          top: r.top - hostRect.top + host.scrollTop,
          width: r.width,
          height: r.height,
          center: left + r.width / 2,
        });
      });

      if (slots.length === 0) return;

      const firstSlot = slots[0]!;
      const lastSlot = slots[slots.length - 1]!;
      const clickedSlot = slots.find((sl) => sl.value === itemValue);
      const isDifferentTab = Boolean(clickedSlot && itemValue !== activeValueRef.current);

      if (isDifferentTab && clickedSlot) {
        pendingTargetRef.current = itemValue;
        const live = getLiveState();
        launchFlight(live, clickedSlot, { takeoffLift: true });
      } else if (clickedSlot) {
        launchPressLift(clickedSlot);
      }

      const liveNow = getLiveState();
      const d = dragRef.current;
      d.active = true;
      d.moved = false;
      d.pointerId = e.pointerId;
      d.startX = e.clientX;
      d.startY = e.clientY;
      d.lastX = e.clientX;
      d.lastTime = performance.now();
      d.smoothVel = 0;
      d.hostLeft = hostRect.left;
      d.minL = firstSlot.left;
      d.maxR = lastSlot.left + lastSlot.width;
      d.dragCenterX = (liveNow.l + liveNow.r) * 0.5;
      d.dragW = Math.max(liveNow.h, liveNow.r - liveNow.l);
      d.slots = slots;
      d.lastEmitted = clickedSlot ? itemValue : activeValueRef.current;

      const finish = (cancelled: boolean) => {
        const wasMoved = d.moved;
        const targetVal = d.lastEmitted ?? itemValue;
        const releaseVel =
          wasMoved && !cancelled ? Math.max(-2200, Math.min(2200, d.smoothVel)) : 0;

        d.active = false;
        d.moved = false;
        draggingRef.current = false;
        stopDragLoop();
        detachDrag();
        setPreviewValue(undefined);

        if (wasMoved && !cancelled) {
          suppressClickUntilRef.current = Date.now() + 240;
          const slot = d.slots.find((sl) => sl.value === targetVal);
          if (slot) {
            pendingTargetRef.current = targetVal;
            const ds = dragStateRef.current;
            launchFlight(
              {
                l: ds.l,
                r: ds.r,
                vl: releaseVel * 0.85,
                vr: releaseVel * 0.85,
                h: ds.h,
                vh: ds.vh,
              },
              slot,
              { takeoffLift: false },
            );
          }
          if (commitOnReleaseRef.current && targetVal !== activeValueRef.current) {
            onSelectRef.current(targetVal);
          }
        } else if (cancelled) {
          pendingTargetRef.current = undefined;
          const activeSlot = d.slots.find((sl) => sl.value === activeValueRef.current);
          if (activeSlot) {
            launchFlight(getLiveState(), activeSlot, { takeoffLift: false });
          }
        } else if (!isDifferentTab && clickedSlot) {
          launchFlight(
            {
              l: clickedSlot.left - clickedSlot.width * 0.015,
              r: clickedSlot.left + clickedSlot.width * 1.015,
              vl: 0,
              vr: 0,
              h: clickedSlot.height * 1.13,
              vh: 0,
            },
            clickedSlot,
            { takeoffLift: false },
          );
        }
      };

      const onWindowPointerMove = (ev: PointerEvent) => {
        if (!d.active || ev.pointerId !== d.pointerId) return;
        const absDx = Math.abs(ev.clientX - d.startX);
        const absDy = Math.abs(ev.clientY - d.startY);
        if (!d.moved) {
          if (absDx < thresholdPx && absDy < thresholdPx) return;
          if (absDy > absDx) {
            finish(true);
            return;
          }
          const snap = getLiveState();
          const rest = restRef.current;
          cancelAnimations();
          dragStateRef.current = {
            l: snap.l,
            r: snap.r,
            vl: snap.vl,
            vr: snap.vr,
            h: snap.h,
            vh: snap.vh,
            cy: rest.cy,
            baseW: Math.max(rest.h, rest.r - rest.l),
            baseH: rest.h,
          };
          d.moved = true;
          draggingRef.current = true;
          startDragLoop();
        }

        const now = performance.now();
        const dt = Math.max(0.004, (now - d.lastTime) / 1000);
        const instantVel = (ev.clientX - d.lastX) / dt;
        d.smoothVel = Math.max(-2200, Math.min(2200, d.smoothVel * 0.55 + instantVel * 0.45));
        d.lastX = ev.clientX;
        d.lastTime = now;

        const currentHost = hostRef.current;
        const scrollLeft = currentHost ? currentHost.scrollLeft : 0;
        const localX = ev.clientX - d.hostLeft + scrollLeft;
        d.dragCenterX = localX;

        let nearest = d.slots[0]!;
        let minDist = Number.POSITIVE_INFINITY;
        for (let i = 0; i < d.slots.length; i += 1) {
          const sl = d.slots[i]!;
          const dist = Math.abs(localX - sl.center);
          if (dist < minDist) {
            minDist = dist;
            nearest = sl;
          }
        }

        d.dragW = nearest.width;
        if (nearest.value !== d.lastEmitted) {
          d.lastEmitted = nearest.value;
          setPreviewValue(nearest.value);
          if (!commitOnReleaseRef.current) {
            onSelectRef.current(nearest.value);
          }
        }
      };

      const onWindowPointerUp = (ev: PointerEvent) => {
        if (!d.active || ev.pointerId !== d.pointerId) return;
        finish(false);
      };
      const onWindowPointerCancel = (ev: PointerEvent) => {
        if (!d.active || ev.pointerId !== d.pointerId) return;
        finish(true);
      };
      const onWindowBlur = () => {
        if (!d.active) return;
        finish(true);
      };

      window.addEventListener("pointermove", onWindowPointerMove, { passive: true });
      window.addEventListener("pointerup", onWindowPointerUp, { passive: true });
      window.addEventListener("pointercancel", onWindowPointerCancel, { passive: true });
      window.addEventListener("blur", onWindowBlur);
      d.cleanup = () => {
        window.removeEventListener("pointermove", onWindowPointerMove);
        window.removeEventListener("pointerup", onWindowPointerUp);
        window.removeEventListener("pointercancel", onWindowPointerCancel);
        window.removeEventListener("blur", onWindowBlur);
      };
    },
    [
      cancelAnimations,
      detachDrag,
      getLiveState,
      hostRef,
      itemRefs,
      launchFlight,
      launchPressLift,
      startDragLoop,
      stopDragLoop,
      thresholdPx,
    ],
  );

  return {
    pillRef,
    ready,
    previewValue,
    shouldSuppressClick,
    onPointerDownItem,
  };
}
