"use client";
/* @tone-ui-primitive */

import { AnimatePresence, motion } from "motion/react";
import * as React from "react";
import { toneCn } from "@/lib/tone-cn";
import { resolveToneLocaleDirection } from "@/lib/tone-format";
import {
  TONE_PAGE_ENTER_TRANSITION,
  TONE_PAGE_EXIT_TRANSITION,
  TONE_PAGE_TRAVEL,
  TONE_SPRING_FLUID,
  TONE_SPRING_SNAPPY,
} from "@/lib/tone-motion";
import { useReducedMotion, useToneInstantMotion, useToneLocale } from "@/lib/tone-runtime";

export type TonePageTransitionKind = "sibling" | "forward" | "back" | "fade" | "none";

export interface ToneViewTransitionHandle {
  finished?: Promise<void>;
  ready?: Promise<void>;
  updateCallbackDone?: Promise<void>;
}

type ViewTransitionDocument = Document & {
  startViewTransition?: (
    cb: (() => void | Promise<void>) | { update: () => void | Promise<void>; types?: string[] },
  ) => ToneViewTransitionHandle;
};

/**
 * Determine spatial navigation direction between two pathname strings.
 * - Cross top-level section (e.g. `/` <-> `/system` <-> `/components` <-> `/ai`, or `/components/button` -> `/system`) -> `"sibling"`
 * - Deeper path within the same top-level section -> `"forward"` (hierarchical drill-in)
 * - Shallower path within the same top-level section -> `"back"` (hierarchical pop)
 * - Same depth -> `"sibling"` (peer tab / route switch)
 */
function splitToneNavSegments(p: string): string[] {
  const pathnameOnly = p.split(/[?#]/, 1)[0] ?? "";
  return pathnameOnly
    .replace(/^\/(zh-tw|zh|en|ja|ko|fr|de|es|pt|ar)(?=\/|$)/i, "")
    .split("/")
    .filter(Boolean);
}

export function resolveToneNavDirection(
  fromPath: string,
  toPath: string,
): Exclude<TonePageTransitionKind, "fade" | "none"> {
  const fromSegs = splitToneNavSegments(fromPath);
  const toSegs = splitToneNavSegments(toPath);
  if (fromSegs.length === 0 || toSegs.length === 0) return "sibling";
  if (fromSegs[0] !== toSegs[0]) return "sibling";
  if (toSegs.length > fromSegs.length) return "forward";
  if (toSegs.length < fromSegs.length) return "back";
  return "sibling";
}

let toneViewTransitionToken = 0;

/**
 * Trigger a browser View Transition with Tone spatial direction semantics.
 * Falls back cleanly to a synchronous DOM update when View Transitions are unsupported,
 * when `kind === "none"`, or when `prefers-reduced-motion: reduce` / `data-tone-motion="instant"` is active.
 */
export function startToneViewTransition(
  update: () => void | Promise<void>,
  options?: {
    kind?: TonePageTransitionKind;
    types?: string[];
  },
): ToneViewTransitionHandle | null {
  const kind = options?.kind ?? "sibling";
  if (typeof document === "undefined" || kind === "none") {
    void update();
    return null;
  }

  const root = document.documentElement;
  const reduced =
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  const instant = root.getAttribute("data-tone-motion") === "instant";
  const doc = document as ViewTransitionDocument;

  if (reduced || instant || typeof doc.startViewTransition !== "function") {
    void update();
    return null;
  }

  const transitionToken = ++toneViewTransitionToken;
  root.dataset.toneNavDir = kind;
  const cleanup = () => {
    if (toneViewTransitionToken === transitionToken && root.dataset.toneNavDir === kind) {
      delete root.dataset.toneNavDir;
    }
  };

  try {
    const types = options?.types ?? [kind];
    const vt = doc.startViewTransition({ update, types });
    vt?.finished?.then(cleanup, cleanup);
    return vt ?? null;
  } catch {
    try {
      const vt = doc.startViewTransition(update);
      vt?.finished?.then(cleanup, cleanup);
      return vt ?? null;
    } catch {
      cleanup();
      void update();
      return null;
    }
  }
}

/**
 * Hook exposing Tone's View Transition helper with support & reduced-motion flags.
 */
export function useToneViewTransition() {
  const reduced = useReducedMotion();
  const [isSupported, setIsSupported] = React.useState(false);

  React.useEffect(() => {
    setIsSupported(
      typeof document !== "undefined" &&
        typeof (document as ViewTransitionDocument).startViewTransition === "function",
    );
  }, []);

  const start = React.useCallback(
    (
      update: () => void | Promise<void>,
      options?: { kind?: TonePageTransitionKind; types?: string[] },
    ) => {
      if (reduced) {
        void update();
        return null;
      }
      return startToneViewTransition(update, options);
    },
    [reduced],
  );

  return { start, isSupported, reduced };
}

export interface TonePageTransitionProps {
  /** Key identifying the active page/route segment (e.g. pathname or view id). */
  transitionKey: string | number;
  /** Spatial navigation relationship: `"sibling"` (default), `"forward"`, `"back"`, `"fade"`, or `"none"`. */
  kind?: TonePageTransitionKind;
  /** Spring curve for directional travel (`"fluid"` 260ms default, `"snappy"` 240ms). */
  spring?: "fluid" | "snappy";
  /** `"enter"` (default) animates newly mounted views without delaying unmounts; `"presence"` runs full exit + enter via AnimatePresence. */
  mode?: "enter" | "presence";
  /** Optional shared-element or page view-transition-name applied to the container. */
  viewTransitionName?: string;
  className?: string;
  children: React.ReactNode;
}

/**
 * Router-agnostic, top-aligned page transition container following Tone UI spatial motion rules:
 * - Sibling / Fade: calm 180ms opacity cross-fade with 0px travel (zero vertical jump)
 * - Forward / Back: restrained 14px directional travel powered by official `fluid` (260ms) / `snappy` (240ms) spring
 * - None / `prefers-reduced-motion: reduce` / `data-tone-motion="instant"`: 0ms instant cut with zero flicker
 * - Clears residual `transform` on settle so fixed descendants are never trapped, and avoids FLIP/LOAF reflows.
 */
export function TonePageTransition({
  transitionKey,
  kind = "sibling",
  spring = "fluid",
  mode = "enter",
  viewTransitionName,
  className = "",
  children,
}: TonePageTransitionProps) {
  const reduced = useReducedMotion();
  const instant = useToneInstantMotion();
  const isRtl = resolveToneLocaleDirection(useToneLocale()) === "rtl";
  const dirSign = isRtl ? -1 : 1;
  const containerRef = React.useRef<HTMLDivElement | null>(null);
  const [hasMounted, setHasMounted] = React.useState(false);

  React.useEffect(() => {
    setHasMounted(true);
  }, []);

  const style = viewTransitionName ? { viewTransitionName } : undefined;

  if (kind === "none" || instant || reduced) {
    return (
      <div
        data-slot="page-transition"
        data-kind={kind}
        className={toneCn("min-w-0", className)}
        style={style}
      >
        {children}
      </div>
    );
  }

  const isDirectional = kind === "forward" || kind === "back";
  const travelX = !isDirectional
    ? 0
    : kind === "forward"
      ? TONE_PAGE_TRAVEL * dirSign
      : -TONE_PAGE_TRAVEL * dirSign;

  const exitX = !isDirectional
    ? 0
    : kind === "forward"
      ? -Math.round(TONE_PAGE_TRAVEL * 0.45) * dirSign
      : Math.round(TONE_PAGE_TRAVEL * 0.7) * dirSign;

  const springCurve = spring === "snappy" ? TONE_SPRING_SNAPPY : TONE_SPRING_FLUID;
  const enterTransition = isDirectional
    ? { x: springCurve, opacity: TONE_PAGE_ENTER_TRANSITION }
    : TONE_PAGE_ENTER_TRANSITION;
  const exitTransition = TONE_PAGE_EXIT_TRANSITION;

  const clearResidualTransform = () => {
    if (containerRef.current) {
      containerRef.current.style.transform = "";
    }
  };

  if (mode === "presence") {
    return (
      <AnimatePresence mode="wait" initial={false}>
        <motion.div
          ref={containerRef}
          key={transitionKey}
          data-slot="page-transition"
          data-kind={kind}
          initial={isDirectional ? { opacity: 0, x: travelX } : { opacity: 0 }}
          animate={{ opacity: 1, x: 0, transition: enterTransition }}
          exit={
            isDirectional
              ? { opacity: 0, x: exitX, transition: exitTransition }
              : { opacity: 0, transition: exitTransition }
          }
          onAnimationComplete={clearResidualTransform}
          className={toneCn("min-w-0", className)}
          style={style}
        >
          {children}
        </motion.div>
      </AnimatePresence>
    );
  }

  return (
    <motion.div
      ref={containerRef}
      key={transitionKey}
      data-slot="page-transition"
      data-kind={kind}
      initial={hasMounted ? (isDirectional ? { opacity: 0, x: travelX } : { opacity: 0 }) : false}
      animate={{ opacity: 1, x: 0 }}
      transition={enterTransition}
      onAnimationComplete={clearResidualTransform}
      className={toneCn("min-w-0", className)}
      style={style}
    >
      {children}
    </motion.div>
  );
}

export const PageTransition = TonePageTransition;
