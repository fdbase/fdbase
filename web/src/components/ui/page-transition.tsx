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
  TONE_REDUCED_TRANSITION,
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
  /** `"enter"` (default) animates newly mounted views without delaying unmounts; `"presence"` runs full exit + enter via AnimatePresence. */
  mode?: "enter" | "presence";
  /** Optional shared-element or page view-transition-name applied to the container. */
  viewTransitionName?: string;
  className?: string;
  children: React.ReactNode;
}

/**
 * Router-agnostic page transition container following Tone UI spatial motion rules:
 * - Sibling / Fade: calm 180ms opacity cross-fade with 0px travel
 * - Forward / Back: restrained 14px directional travel + 180ms settle (exit 120ms)
 * - None: 0ms instant cut for high-frequency utility views
 * - Automatically degrades to 120ms opacity-only under `prefers-reduced-motion: reduce`
 */
export function TonePageTransition({
  transitionKey,
  kind = "sibling",
  mode = "enter",
  viewTransitionName,
  className = "",
  children,
}: TonePageTransitionProps) {
  const reduced = useReducedMotion();
  const instant = useToneInstantMotion();
  const isRtl = resolveToneLocaleDirection(useToneLocale()) === "rtl";
  const dirSign = isRtl ? -1 : 1;
  const [hasMounted, setHasMounted] = React.useState(false);

  React.useEffect(() => {
    setHasMounted(true);
  }, []);

  if (kind === "none" || instant) {
    return (
      <div
        className={toneCn("min-w-0", className)}
        style={viewTransitionName ? { viewTransitionName } : undefined}
      >
        {children}
      </div>
    );
  }

  const travelX =
    reduced || kind === "sibling" || kind === "fade"
      ? 0
      : kind === "forward"
        ? TONE_PAGE_TRAVEL * dirSign
        : -TONE_PAGE_TRAVEL * dirSign;

  const exitX =
    reduced || kind === "sibling" || kind === "fade"
      ? 0
      : kind === "forward"
        ? -Math.round(TONE_PAGE_TRAVEL * 0.45) * dirSign
        : Math.round(TONE_PAGE_TRAVEL * 0.7) * dirSign;

  const enterTransition = reduced ? TONE_REDUCED_TRANSITION : TONE_PAGE_ENTER_TRANSITION;
  const exitTransition = reduced ? TONE_REDUCED_TRANSITION : TONE_PAGE_EXIT_TRANSITION;
  const style = viewTransitionName ? { viewTransitionName } : undefined;

  if (mode === "presence") {
    return (
      <AnimatePresence mode="wait" initial={false}>
        <motion.div
          key={transitionKey}
          initial={{ opacity: 0, x: travelX }}
          animate={{ opacity: 1, x: 0, transition: enterTransition }}
          exit={{ opacity: 0, x: exitX, transition: exitTransition }}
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
      key={transitionKey}
      initial={hasMounted ? { opacity: 0, x: travelX } : false}
      animate={{ opacity: 1, x: 0 }}
      transition={enterTransition}
      className={toneCn("min-w-0", className)}
      style={style}
    >
      {children}
    </motion.div>
  );
}

export const PageTransition = TonePageTransition;
