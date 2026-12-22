"use client";

/* @tone-ui-primitive */

import { ToneGlass } from "@/components/ui/glass";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { toneCn } from "@/lib/tone-cn";
import type { ToneLocale } from "@/lib/tone-format";
import { triggerToneHaptic, useToneLocale } from "@/lib/tone-runtime";
import {
  GripHorizontal,
  GripVertical,
  PanelLeftClose,
  PanelLeftOpen,
  PanelRightClose,
  PanelRightOpen,
} from "lucide-react";
import * as React from "react";
import {
  Group as ResizableGroup,
  Panel as ResizablePanel,
  Separator as ResizableSeparator,
  useGroupRef,
} from "react-resizable-panels";

export type ToneSplitPaneCollapsed = "first" | "second" | "third" | null;

export interface ToneSplitPaneProps {
  first: React.ReactNode;
  second: React.ReactNode;
  /** Optional third pane enabling a 3-column workbench layout */
  third?: React.ReactNode;
  direction?: "horizontal" | "vertical";
  /** Automatically stack vertically when container width falls below this threshold (px) */
  stackBelow?: number;
  /** Ratio of first pane (0.1..0.9, default 0.42 for 2-pane or 0.24 for 3-pane) */
  defaultRatio?: number;
  ratio?: number;
  onRatioChange?: (ratio: number) => void;
  /** Ratio of third pane when `third` is provided (0.1..0.5, default 0.26) */
  defaultThirdRatio?: number;
  thirdRatio?: number;
  onThirdRatioChange?: (ratio: number) => void;
  /** Persist pane ratios across reloads via localStorage */
  storageKey?: string;
  minFirstPx?: number;
  minSecondPx?: number;
  minThirdPx?: number;
  /** Allow collapsing first pane (`true`/`"first"`), second (`"second"`), or both edges (`"both"`) */
  collapsible?: boolean | "first" | "second" | "both";
  collapsed?: ToneSplitPaneCollapsed;
  onCollapsedChange?: (collapsed: ToneSplitPaneCollapsed) => void;
  /** Labels shown on the floating overlay glass restore pill */
  firstLabel?: string;
  secondLabel?: string;
  thirdLabel?: string;
  locale?: ToneLocale;
  className?: string;
  firstClassName?: string;
  secondClassName?: string;
  thirdClassName?: string;
}

function readStoredSplitRatios(key?: string): { r1?: number; r3?: number } | null {
  if (!key || typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(`tone-split:${key}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { r1?: number; r3?: number };
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

export function ToneSplitPane({
  first,
  second,
  third,
  direction = "horizontal",
  stackBelow = 600,
  defaultRatio,
  ratio: controlledRatio,
  onRatioChange,
  defaultThirdRatio = 0.26,
  thirdRatio: controlledThirdRatio,
  onThirdRatioChange,
  storageKey,
  minFirstPx = 150,
  minSecondPx = 150,
  minThirdPx = 160,
  collapsible = false,
  collapsed: controlledCollapsed,
  onCollapsedChange,
  firstLabel,
  secondLabel,
  thirdLabel,
  locale: localeProp,
  className = "",
  firstClassName = "",
  secondClassName = "",
  thirdClassName = "",
}: ToneSplitPaneProps) {
  const isZh = useToneLocale(localeProp) === "zh";
  const hasThird = third !== undefined && third !== null;
  const resolvedDefaultRatio = defaultRatio ?? (hasThird ? 0.24 : 0.42);

  const containerRef = React.useRef<HTMLDivElement | null>(null);
  const groupRef = useGroupRef();
  // Always initialize from deterministic props to prevent SSR/client hydration mismatch;
  // hydrate persisted ratios from localStorage after mount in useEffect.
  const [internalRatio, setInternalRatio] = React.useState<number>(resolvedDefaultRatio);
  const [internalThirdRatio, setInternalThirdRatio] = React.useState<number>(defaultThirdRatio);
  const [internalCollapsed, setInternalCollapsed] = React.useState<ToneSplitPaneCollapsed>(null);
  const [narrowStack, setNarrowStack] = React.useState(false);

  React.useEffect(() => {
    const stored = readStoredSplitRatios(storageKey);
    if (!stored) return;
    const clampedR3 =
      typeof stored.r3 === "number" && Number.isFinite(stored.r3)
        ? Math.max(0.1, Math.min(0.45, stored.r3))
        : null;
    if (controlledThirdRatio === undefined && clampedR3 !== null) {
      setInternalThirdRatio(clampedR3);
    }
    if (
      controlledRatio === undefined &&
      typeof stored.r1 === "number" &&
      Number.isFinite(stored.r1)
    ) {
      const effectiveR3 = controlledThirdRatio ?? clampedR3 ?? defaultThirdRatio;
      const maxR1 = hasThird ? Math.max(0.2, 0.85 - effectiveR3) : 0.9;
      setInternalRatio(Math.max(0.1, Math.min(maxR1, stored.r1)));
    }
  }, [storageKey, controlledRatio, controlledThirdRatio, defaultThirdRatio, hasThird]);

  const ratio = controlledRatio ?? internalRatio;
  const thirdRatio = controlledThirdRatio ?? internalThirdRatio;
  const collapsed = controlledCollapsed !== undefined ? controlledCollapsed : internalCollapsed;
  const effectiveDir: "horizontal" | "vertical" =
    direction === "horizontal" && narrowStack ? "vertical" : direction;

  const persistRatios = React.useCallback(
    (r1: number, r3: number) => {
      if (!storageKey || typeof window === "undefined") return;
      try {
        window.localStorage.setItem(`tone-split:${storageKey}`, JSON.stringify({ r1, r3 }));
      } catch {
        // ignore storage quota failures
      }
    },
    [storageKey],
  );

  const setRatio = React.useCallback(
    (next: number) => {
      const maxR1 = hasThird ? Math.max(0.2, 0.85 - thirdRatio) : 0.9;
      const clamped = Math.max(0.1, Math.min(maxR1, next));
      if (controlledRatio === undefined) setInternalRatio(clamped);
      persistRatios(clamped, thirdRatio);
      onRatioChange?.(clamped);
    },
    [controlledRatio, hasThird, onRatioChange, persistRatios, thirdRatio],
  );

  const setThirdRatio = React.useCallback(
    (next: number) => {
      const maxR3 = Math.max(0.15, 0.85 - ratio);
      const clamped = Math.max(0.12, Math.min(maxR3, next));
      if (controlledThirdRatio === undefined) setInternalThirdRatio(clamped);
      persistRatios(ratio, clamped);
      onThirdRatioChange?.(clamped);
    },
    [controlledThirdRatio, onThirdRatioChange, persistRatios, ratio],
  );

  const setCollapsed = React.useCallback(
    (next: ToneSplitPaneCollapsed) => {
      if (controlledCollapsed === undefined) setInternalCollapsed(next);
      onCollapsedChange?.(next);
      triggerToneHaptic("selection");
    },
    [controlledCollapsed, onCollapsedChange],
  );

  React.useEffect(() => {
    const el = containerRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver((entries) => {
      const width = entries[0]?.contentRect.width ?? 800;
      setNarrowStack(width > 0 && width < stackBelow);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [stackBelow]);

  const canCollapseFirst =
    collapsible === true || collapsible === "first" || collapsible === "both";
  const canCollapseSecond = collapsible === "second" || collapsible === "both";
  const canCollapseThird =
    hasThird && (collapsible === true || collapsible === "both" || collapsible === "second");

  const firstPct =
    collapsed === "first"
      ? 0
      : !hasThird && collapsed === "second"
        ? 100
        : Math.round(ratio * 1000) / 10;
  const thirdPct = !hasThird ? 0 : collapsed === "third" ? 0 : Math.round(thirdRatio * 1000) / 10;
  const secondPct = Math.max(0, Math.round((100 - firstPct - thirdPct) * 10) / 10);
  const isHoriz = effectiveDir === "horizontal";

  const handleLayoutChanged = React.useCallback(
    (layout: Record<string, number>) => {
      const nextFirst = layout.first;
      const nextThird = layout.third;
      if (typeof nextFirst === "number" && collapsed !== "first") {
        setRatio(nextFirst / 100);
      }
      if (hasThird && typeof nextThird === "number" && collapsed !== "third") {
        setThirdRatio(nextThird / 100);
      }
    },
    [collapsed, hasThird, setRatio, setThirdRatio],
  );

  const renderDivider = (which: "primary" | "secondary") => {
    const isPrimary = which === "primary";
    const showFirstBtn = isPrimary && canCollapseFirst;
    const showSecondBtn = isPrimary && !hasThird && canCollapseSecond;
    const showThirdBtn = !isPrimary && canCollapseThird;

    return (
      <ResizableSeparator
        aria-label={isZh ? "调整分栏宽度" : "Resize split pane"}
        onDoubleClick={() => {
          setCollapsed(null);
          if (isPrimary) setRatio(resolvedDefaultRatio);
          else setThirdRatio(defaultThirdRatio);
        }}
        className={[
          "tone-focus group relative z-10 flex shrink-0 items-center justify-center touch-none bg-[var(--tone-border)] transition-colors data-[separator=active]:bg-[var(--tone-accent)]",
          isHoriz ? "w-px cursor-col-resize" : "h-px cursor-row-resize",
        ].join(" ")}
      >
        <span
          className={
            isHoriz
              ? "absolute inset-y-0 -right-1.5 -left-1.5"
              : "absolute inset-x-0 -top-1.5 -bottom-1.5"
          }
          aria-hidden="true"
        />
        <span
          className={[
            "pointer-events-none absolute transition-colors bg-transparent group-hover:bg-[var(--tone-border-hover)] group-data-[separator=active]:bg-[var(--tone-accent)]",
            isHoriz ? "inset-y-0 w-[3px]" : "inset-x-0 h-[3px]",
          ].join(" ")}
          aria-hidden="true"
        />
        <span
          className={[
            "pointer-events-none relative z-10 flex items-center justify-center rounded-[var(--tone-radius-pill)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] text-[var(--tone-ink-muted)] shadow-[var(--tone-shadow-xs)] transition-colors group-hover:border-[var(--tone-border-hover)] group-hover:text-[var(--tone-ink)] group-data-[separator=active]:border-[var(--tone-accent)] group-data-[separator=active]:text-[var(--tone-accent-ink)]",
            isHoriz ? "h-7 w-3.5" : "h-3.5 w-7",
          ].join(" ")}
        >
          {isHoriz ? (
            <GripVertical size={10} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
          ) : (
            <GripHorizontal size={10} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
          )}
        </span>

        {(showFirstBtn || showSecondBtn || showThirdBtn) && (
          <div
            onPointerDown={(e) => e.stopPropagation()}
            className="tone-hover-reveal absolute top-2 z-20 flex flex-col gap-1"
          >
            {showFirstBtn && (
              <button
                type="button"
                aria-label={
                  collapsed === "first"
                    ? isZh
                      ? "展开左侧面板"
                      : "Restore first pane"
                    : isZh
                      ? "折叠左侧面板"
                      : "Collapse first pane"
                }
                onClick={(e) => {
                  e.stopPropagation();
                  setCollapsed(collapsed === "first" ? null : "first");
                }}
                className="tone-focus tone-touch-target flex h-5 w-5 cursor-pointer items-center justify-center rounded-[var(--tone-radius-sm)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] text-[var(--tone-ink-muted)] shadow-[var(--tone-shadow-xs)] hover:border-[var(--tone-border-hover)] hover:text-[var(--tone-ink)]"
              >
                {collapsed === "first" ? (
                  <PanelLeftOpen size={11} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                ) : (
                  <PanelLeftClose size={11} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                )}
              </button>
            )}
            {(showSecondBtn || showThirdBtn) && (
              <button
                type="button"
                aria-label={
                  collapsed === (hasThird ? "third" : "second")
                    ? isZh
                      ? "展开右侧面板"
                      : "Restore trailing pane"
                    : isZh
                      ? "折叠右侧面板"
                      : "Collapse trailing pane"
                }
                onClick={(e) => {
                  e.stopPropagation();
                  const target: ToneSplitPaneCollapsed = hasThird ? "third" : "second";
                  setCollapsed(collapsed === target ? null : target);
                }}
                className="tone-focus tone-touch-target flex h-5 w-5 cursor-pointer items-center justify-center rounded-[var(--tone-radius-sm)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] text-[var(--tone-ink-muted)] shadow-[var(--tone-shadow-xs)] hover:border-[var(--tone-border-hover)] hover:text-[var(--tone-ink)]"
              >
                {collapsed === (hasThird ? "third" : "second") ? (
                  <PanelRightOpen size={11} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                ) : (
                  <PanelRightClose size={11} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                )}
              </button>
            )}
          </div>
        )}
      </ResizableSeparator>
    );
  };

  const restoreLabel =
    collapsed === "first"
      ? (firstLabel ?? (isZh ? "展开左侧栏" : "Show left pane"))
      : collapsed === "third"
        ? (thirdLabel ?? (isZh ? "展开右侧栏" : "Show inspector"))
        : (secondLabel ?? (isZh ? "展开右侧栏" : "Show right pane"));

  return (
    <div
      ref={containerRef}
      className={toneCn(
        "relative flex min-h-0 min-w-0 overflow-hidden rounded-[var(--tone-radius-xl)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)]",
        className,
      )}
    >
      <ResizableGroup
        key={`${effectiveDir}-${collapsed ?? "open"}-${hasThird ? 3 : 2}`}
        groupRef={groupRef}
        orientation={effectiveDir}
        onLayoutChanged={handleLayoutChanged}
        className="h-full w-full"
      >
        {collapsed !== "first" && (
          <ResizablePanel
            id="first"
            defaultSize={`${firstPct}%`}
            minSize={`${Math.min(40, Math.round((minFirstPx / 1000) * 100))}%`}
            className={toneCn("tone-scrollbar min-h-0 min-w-0 overflow-auto", firstClassName)}
          >
            {first}
          </ResizablePanel>
        )}

        {collapsed !== "first" && (hasThird || collapsed !== "second") && renderDivider("primary")}

        {(hasThird || collapsed !== "second") && (
          <ResizablePanel
            id="second"
            defaultSize={`${secondPct}%`}
            minSize={`${Math.min(40, Math.round((minSecondPx / 1000) * 100))}%`}
            className={toneCn("tone-scrollbar min-h-0 min-w-0 overflow-auto", secondClassName)}
          >
            {second}
          </ResizablePanel>
        )}

        {hasThird && collapsed !== "third" && (
          <>
            {renderDivider("secondary")}
            <ResizablePanel
              id="third"
              defaultSize={`${thirdPct}%`}
              minSize={`${Math.min(40, Math.round((minThirdPx / 1000) * 100))}%`}
              className={toneCn("tone-scrollbar min-h-0 min-w-0 overflow-auto", thirdClassName)}
            >
              {third}
            </ResizablePanel>
          </>
        )}
      </ResizableGroup>

      {/* Floating Overlay Glass Edge Restore Pill */}
      {collapsed !== null && (
        <div
          className={toneCn(
            "pointer-events-none absolute z-30",
            isHoriz
              ? collapsed === "first"
                ? "top-3 start-3"
                : "top-3 end-3"
              : collapsed === "first"
                ? "top-3 left-1/2 -translate-x-1/2"
                : "bottom-3 left-1/2 -translate-x-1/2",
          )}
        >
          <ToneGlass
            tier="floating"
            rounded="pill"
            interactive
            className="pointer-events-auto inline-flex items-center"
          >
            <button
              type="button"
              onClick={() => setCollapsed(null)}
              style={{ fontSize: "var(--tone-text-sm)" }}
              className="tone-focus tone-touch-target inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-[var(--tone-radius-pill)] px-3 font-medium text-[var(--tone-ink)] transition-colors hover:bg-[var(--tone-bg-hover)]"
            >
              {collapsed === "first" ? (
                <PanelLeftOpen size={12} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
              ) : (
                <PanelRightOpen size={12} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
              )}
              <span>{restoreLabel}</span>
            </button>
          </ToneGlass>
        </div>
      )}
    </div>
  );
}
