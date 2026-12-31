/* @tone-ui-primitive */
import * as React from "react";
import { toneCn } from "./cn";
import { useToneMotionMode } from "./runtime";

export type TonePresenceState = "entering" | "open" | "exiting";

/**
 * Official Tone UI v1.3 interruptible bidirectional mount/exit state machine for overlays.
 * Attaches to `elementRef` to finish cleanly on `transitionend` / running Web Animations so
 * slow-motion audits and dropped frames never desync unmount from the exit animation.
 */
export function usePresence(
  open: boolean,
  exitMs = 120,
  elementRef?: React.RefObject<HTMLElement | null>,
): { present: boolean; state: TonePresenceState } {
  const mode = useToneMotionMode();
  const reduced = mode !== "normal";
  const [present, setPresent] = React.useState(open);
  const [state, setState] = React.useState<TonePresenceState>(open ? "open" : "exiting");
  const presentRef = React.useRef(present);
  presentRef.current = present;
  const timerRef = React.useRef<number | null>(null);
  const rafRef = React.useRef<number | null>(null);

  React.useEffect(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    if (rafRef.current !== null) {
      window.cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }

    let cancelled = false;
    let cleanupNode: (() => void) | null = null;

    if (open) {
      setPresent(true);
      presentRef.current = true;
      if (mode === "instant") {
        setState("open");
        return;
      }
      setState("entering");
      rafRef.current = window.requestAnimationFrame(() => {
        rafRef.current = window.requestAnimationFrame(() => {
          setState("open");
        });
      });
    } else if (presentRef.current) {
      setState("exiting");
      const delay = mode === "instant" ? 0 : reduced ? 120 : exitMs;
      if (delay <= 0) {
        presentRef.current = false;
        setPresent(false);
      } else {
        const el = elementRef?.current ?? null;
        const finishExit = () => {
          if (cancelled) return;
          cancelled = true;
          cleanupNode?.();
          cleanupNode = null;
          if (timerRef.current !== null) {
            window.clearTimeout(timerRef.current);
            timerRef.current = null;
          }
          presentRef.current = false;
          setPresent(false);
        };

        const onTransitionEnd = (e: Event) => {
          if (el && e.target !== el) return;
          finishExit();
        };

        if (el) {
          el.addEventListener("transitionend", onTransitionEnd);
          el.addEventListener("transitioncancel", onTransitionEnd);
          cleanupNode = () => {
            el.removeEventListener("transitionend", onTransitionEnd);
            el.removeEventListener("transitioncancel", onTransitionEnd);
          };
        }

        timerRef.current = window.setTimeout(
          () => {
            const running =
              el && typeof el.getAnimations === "function"
                ? el.getAnimations().filter((a) => a.playState === "running")
                : [];
            if (running.length > 0) {
              void Promise.allSettled(running.map((a) => a.finished)).then(finishExit);
            } else {
              finishExit();
            }
          },
          delay + (el ? 60 : 0),
        );
      }
    }

    return () => {
      cancelled = true;
      cleanupNode?.();
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
      if (rafRef.current !== null) window.cancelAnimationFrame(rafRef.current);
    };
  }, [open, exitMs, mode, reduced, elementRef]);

  return { present, state };
}

export interface ToneCollapseProps extends React.HTMLAttributes<HTMLDivElement> {
  open: boolean;
  innerClassName?: string;
  unmountOnExit?: boolean;
  onTransitionDone?: (open: boolean) => void;
  children: React.ReactNode;
}

/**
 * Interruptible zero-reflow height collapse primitive powered by CSS `grid-template-rows: 0fr -> 1fr`
 * (180ms enter / 120ms accelerating exit, 120ms opacity under reduced motion, 0ms in instant mode).
 */
export function ToneCollapse({
  open,
  innerClassName = "",
  unmountOnExit = false,
  onTransitionDone,
  className = "",
  onTransitionEnd,
  children,
  ...rest
}: ToneCollapseProps) {
  const mode = useToneMotionMode();
  const rootRef = React.useRef<HTMLDivElement | null>(null);
  const [mounted, setMounted] = React.useState(open);
  const [visualOpen, setVisualOpen] = React.useState(open);
  const onDoneRef = React.useRef(onTransitionDone);
  onDoneRef.current = onTransitionDone;
  const mountedRef = React.useRef(open);
  const prevOpenRef = React.useRef(open);
  const settledRef = React.useRef(true);
  const exitTimerRef = React.useRef<number | null>(null);

  const clearExitTimer = React.useCallback(() => {
    if (exitTimerRef.current !== null) {
      window.clearTimeout(exitTimerRef.current);
      exitTimerRef.current = null;
    }
  }, []);

  const reportDone = React.useCallback((nextOpen: boolean) => {
    if (settledRef.current) return;
    settledRef.current = true;
    onDoneRef.current?.(nextOpen);
  }, []);

  React.useEffect(() => {
    clearExitTimer();
    const openChanged = prevOpenRef.current !== open;
    if (openChanged) {
      prevOpenRef.current = open;
      settledRef.current = false;
    }

    if (!unmountOnExit) {
      mountedRef.current = true;
      setMounted(true);
      setVisualOpen(open);
      if (openChanged && (mode === "instant" || typeof window === "undefined")) {
        reportDone(open);
      }
      return clearExitTimer;
    }

    if (open) {
      mountedRef.current = true;
      setMounted(true);
      if (mode === "instant" || typeof window === "undefined") {
        setVisualOpen(true);
        if (openChanged) reportDone(true);
        return clearExitTimer;
      }
      let raf2 = 0;
      const raf1 = window.requestAnimationFrame(() => {
        raf2 = window.requestAnimationFrame(() => {
          setVisualOpen(true);
        });
      });
      return () => {
        clearExitTimer();
        window.cancelAnimationFrame(raf1);
        window.cancelAnimationFrame(raf2);
      };
    }

    setVisualOpen(false);
    if (!mountedRef.current && !openChanged) {
      return clearExitTimer;
    }
    if (mode === "instant" || typeof window === "undefined") {
      mountedRef.current = false;
      setMounted(false);
      reportDone(false);
      return clearExitTimer;
    }
    let cancelled = false;
    const finishUnmount = () => {
      if (cancelled) return;
      exitTimerRef.current = null;
      mountedRef.current = false;
      setMounted(false);
      reportDone(false);
    };
    exitTimerRef.current = window.setTimeout(finishUnmount, 180);
    return () => {
      cancelled = true;
      clearExitTimer();
    };
  }, [open, unmountOnExit, mode, clearExitTimer, reportDone]);

  if (unmountOnExit && !mounted && !open) {
    return null;
  }

  const effectiveOpen = unmountOnExit ? visualOpen : open;

  return (
    <div
      ref={rootRef}
      data-open={effectiveOpen ? "true" : "false"}
      aria-hidden={!open}
      inert={!open}
      onTransitionEnd={(e) => {
        onTransitionEnd?.(e);
        if (e.target !== e.currentTarget) return;
        if (e.propertyName !== "grid-template-rows" && e.propertyName !== "opacity") return;
        if (open !== effectiveOpen) return;
        if (unmountOnExit && !open) {
          clearExitTimer();
          mountedRef.current = false;
          setMounted(false);
        }
        reportDone(open);
      }}
      className={toneCn("tone-collapse", !open && "pointer-events-none", className)}
      {...rest}
    >
      <div className={toneCn("tone-collapse-inner", innerClassName)}>{children}</div>
    </div>
  );
}
