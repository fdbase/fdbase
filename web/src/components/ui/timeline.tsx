"use client";
/* @tone-ui-primitive */

import { AlertTriangle, Check, Circle, Info, XCircle } from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import * as React from "react";
import { toneCn } from "@/lib/tone-cn";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import {
  resolveToneTransition,
  TONE_EXIT_TRANSITION,
  TONE_SPRING_GENTLE,
  TONE_STAGGER,
  toneStaggerDelay,
} from "@/lib/tone-motion";
import { useToneMotionMode } from "@/lib/tone-runtime";
import { ToneAnimatedItem, ToneAnimatedList } from "@/components/ui/animated-list";

export interface ToneTimelineItem {
  id: string;
  title: string;
  time: string;
  detail?: string;
  icon?: React.ReactNode;
  badge?: React.ReactNode;
  meta?: React.ReactNode;
  tone?: "neutral" | "success" | "info" | "warning" | "danger";
}

export interface ToneTimelineProps {
  items: ReadonlyArray<ToneTimelineItem>;
  /** Opt-in bounded stagger entrance on initial mount (<= 150ms cap; default `false` for calm first paint). */
  animateOnMount?: boolean;
  className?: string;
}

/**
 * Chronological vertical event stream with calm architectural neutral paper nodes & 1.5px optical linear icons
 * (zero pastel wash circles, zero meaningless dots), optional badges, spring list updates, and
 * optional bounded mount stagger (`animateOnMount`).
 */
function resolveToneTimelineNode(tone: ToneTimelineItem["tone"]) {
  switch (tone) {
    case "success":
      return {
        border: "var(--tone-border)",
        ink: "var(--tone-ink-secondary)",
        Icon: Check,
      };
    case "info":
      return {
        border: "var(--tone-border)",
        ink: "var(--tone-ink-secondary)",
        Icon: Info,
      };
    case "warning":
      return {
        border: "var(--tone-border)",
        ink: "var(--tone-warning)",
        Icon: AlertTriangle,
      };
    case "danger":
      return {
        border: "var(--tone-danger-border)",
        ink: "var(--tone-danger)",
        Icon: XCircle,
      };
    default:
      return {
        border: "var(--tone-border)",
        ink: "var(--tone-ink-muted)",
        Icon: Circle,
      };
  }
}

function renderTimelineItemContent(item: ToneTimelineItem) {
  const node = resolveToneTimelineNode(item.tone);
  const DefaultIcon = node.Icon;
  return (
    <>
      <span
        aria-hidden="true"
        style={{
          backgroundColor: "var(--tone-bg-surface)",
          borderColor: node.border,
          color: node.ink,
        }}
        className="absolute top-0 -left-8 flex h-6 w-6 items-center justify-center rounded-full border"
      >
        {item.icon ? (
          item.icon
        ) : (
          <DefaultIcon
            size={item.tone ? 12 : 8}
            strokeWidth={TONE_ICON_STROKE}
            absoluteStrokeWidth
          />
        )}
      </span>

      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <span className="flex min-w-0 items-center gap-2">
          <span className="text-[length:var(--tone-text-caption)] font-medium text-[var(--tone-ink)]">
            {item.title}
          </span>
          {item.badge && <span className="inline-flex shrink-0">{item.badge}</span>}
        </span>
        <span className="tone-tabular shrink-0 text-[length:var(--tone-text-sm)] text-[var(--tone-ink-muted)]">
          {item.time}
        </span>
      </div>
      {item.detail && (
        <p className="mt-0.5 text-[length:var(--tone-text-caption)] leading-relaxed text-[var(--tone-ink-muted)]">
          {item.detail}
        </p>
      )}
      {item.meta && (
        <div className="mt-1.5 text-[length:var(--tone-text-sm)] text-[var(--tone-ink-muted)]">
          {item.meta}
        </div>
      )}
    </>
  );
}

export function ToneTimeline({ items, animateOnMount = false, className = "" }: ToneTimelineProps) {
  const motionMode = useToneMotionMode();
  const reduced = motionMode !== "normal";
  const exitTransition = resolveToneTransition(TONE_EXIT_TRANSITION, motionMode);
  const renderItemContent = renderTimelineItemContent;

  return (
    <div className={toneCn("relative pl-8", className)}>
      <span
        aria-hidden="true"
        className="pointer-events-none absolute top-2.5 bottom-2.5 left-[11px] w-px bg-[var(--tone-border)]"
      />
      {animateOnMount ? (
        <div className="space-y-3.5">
          <AnimatePresence mode="popLayout" initial>
            {items.map((item, idx) => (
              <motion.div
                key={item.id}
                layout={!reduced}
                initial={
                  motionMode === "instant" ? false : reduced ? { opacity: 0 } : { opacity: 0, y: 6 }
                }
                animate={reduced ? { opacity: 1 } : { opacity: 1, y: 0 }}
                exit={
                  reduced
                    ? { opacity: 0, transition: exitTransition }
                    : { opacity: 0, y: -4, transition: exitTransition }
                }
                transition={resolveToneTransition(
                  {
                    ...TONE_SPRING_GENTLE,
                    delay: toneStaggerDelay(idx, TONE_STAGGER.base, 0.15),
                  },
                  motionMode,
                )}
                className="relative"
              >
                {renderItemContent(item)}
              </motion.div>
            ))}
          </AnimatePresence>
        </div>
      ) : (
        <ToneAnimatedList className="space-y-3.5">
          {items.map((item) => (
            <ToneAnimatedItem key={item.id} className="relative">
              {renderItemContent(item)}
            </ToneAnimatedItem>
          ))}
        </ToneAnimatedList>
      )}
    </div>
  );
}

export const Timeline = ToneTimeline;
export type TimelineItem = ToneTimelineItem;
export type TimelineProps = ToneTimelineProps;
