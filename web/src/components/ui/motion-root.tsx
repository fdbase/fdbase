"use client";
/* @tone-ui-primitive */

import { LazyMotion, MotionConfig } from "motion/react";
import * as React from "react";
import { TONE_INSTANT_TRANSITION, TONE_REDUCED_TRANSITION } from "@/lib/tone-motion";
import { useToneMotionMode } from "@/lib/tone-runtime";

const loadDomAnimation = () => import("@/lib/motion-features").then((mod) => mod.default);

/* ==========================================================================
 * 0.1 Brand Marks, Motion Physics Engine & Silky Presence Primitives
 * ========================================================================== */

export function ToneMotionRoot({ children }: { children: React.ReactNode }) {
  const mode = useToneMotionMode();

  if (mode === "instant") {
    return (
      <LazyMotion features={loadDomAnimation}>
        <MotionConfig reducedMotion="always" transition={TONE_INSTANT_TRANSITION}>
          {children}
        </MotionConfig>
      </LazyMotion>
    );
  }

  if (mode === "reduced") {
    return (
      <LazyMotion features={loadDomAnimation}>
        <MotionConfig reducedMotion="always" transition={TONE_REDUCED_TRANSITION}>
          {children}
        </MotionConfig>
      </LazyMotion>
    );
  }

  return (
    <LazyMotion features={loadDomAnimation}>
      <MotionConfig reducedMotion="user">{children}</MotionConfig>
    </LazyMotion>
  );
}
