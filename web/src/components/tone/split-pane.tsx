"use client";

/* @tone-ui-primitive */

import { ToneGlass } from "@/components/ui/glass";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { toneCn } from "@/lib/tone-cn";
import { resolveToneLocaleDirection, type ToneLocale } from "@/lib/tone-format";
import { triggerToneHaptic, useToneLocale } from "@/lib/tone-runtime";
import {
  ChevronLeft,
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
export type ToneSplitPaneMobilePane = "first" | "second" | "third";

export interface ToneSplitPaneProps {
  first: React.ReactNode;
  second: React.ReactNode;
  /** Optional third pane enabling a 3-column workbench layout */
  third?: React.ReactNode;
  direction?: "horizontal" | "vertical";
  /** Automatically collapse to mobile single-pane drill-down or vertical stack below this width (px, default 768) */
  stackBelow?: number;
  /** Layout strategy when container width is below `stackBelow` (default `"drilldown"` for single-pane mobile drill-down) */
  mobileMode?: "drilldown" | "stack";
  /** Controlled active pane when in mobile `"drilldown"` mode */
  mobileActivePane?: ToneSplitPaneMobilePane;
  /** Initial active pane for uncontrolled mobile `"drilldown"` mode (default `"first"`) */
  defaultMobilePane?: ToneSplitPaneMobilePane;
  /** Fired when user switches panes or taps Back in mobile `"drilldown"` mode */
  onMobileActivePaneChange?: (pane: ToneSplitPaneMobilePane) => void;
  /** Show built-in `>= 44px` mobile drill-down navigation bar (default `true`) */
  showMobileHeader?: boolean;
  /** Optional custom label for the mobile back button */
  mobileBackLabel?: string;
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
  stackBelow = 768,
  mobileMode = "drilldown",
  mobileActivePane: controlledMobilePane,
  defaultMobilePane = "first",
  onMobileActivePaneChange,
  showMobileHeader = true,
  mobileBackLabel,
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
  const activeLocale = useToneLocale(localeProp);
  const isZh = activeLocale === "zh" || activeLocale === "zh-tw";
  const isRtl = resolveToneLocaleDirection(activeLocale) === "rtl";
  const hasThird = third !== undefined && third !== null;
  const resolvedDefaultRatio = defaultRatio ?? (hasThird ? 0.24 : 0.42);

  const containerRef = React.useRef<HTMLDivElement | null>(null);
  const mobileTabRefs = React.useRef<Array<HTMLButtonElement | null>>([]);
  const groupRef = useGroupRef();
  // Always initialize from deterministic props to prevent SSR/client hydration mismatch;
  // hydrate persisted ratios from localStorage after mount in useEffect.
  const [internalRatio, setInternalRatio] = React.useState<number>(resolvedDefaultRatio);
  const [internalThirdRatio, setInternalThirdRatio] = React.useState<number>(defaultThirdRatio);
  const [internalCollapsed, setInternalCollapsed] = React.useState<ToneSplitPaneCollapsed>(null);
  const [internalMobilePane, setInternalMobilePane] =
    React.useState<ToneSplitPaneMobilePane>(defaultMobilePane);
  const [narrowStack, setNarrowStack] = React.useState(() =>
    typeof window !== "undefined" ? window.innerWidth < stackBelow : false,
  );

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
  const isMobileDrilldown = direction === "horizontal" && narrowStack && mobileMode === "drilldown";
  const effectiveDir: "horizontal" | "vertical" =
    direction === "horizontal" && narrowStack ? "vertical" : direction;

  const activeMobilePane: ToneSplitPaneMobilePane = React.useMemo(() => {
    const raw = controlledMobilePane ?? internalMobilePane;
    if (raw === "third" && !hasThird) return "second";
    return raw;
  }, [controlledMobilePane, hasThird, internalMobilePane]);

  const selectMobilePane = React.useCallback(
    (next: ToneSplitPaneMobilePane) => {
      if (controlledMobilePane === undefined) setInternalMobilePane(next);
      onMobileActivePaneChange?.(next);
      triggerToneHaptic("selection");
    },
    [controlledMobilePane, onMobileActivePaneChange],
  );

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

  if (isMobileDrilldown) {
    const resolvedFirstLabel = firstLabel ?? (isZh ? "列表" : "List");
    const resolvedSecondLabel = secondLabel ?? (isZh ? "详情" : "Detail");
    const resolvedThirdLabel = thirdLabel ?? (isZh ? "检查器" : "Inspector");
    const resolvedBackLabel = mobileBackLabel ?? resolvedFirstLabel;
    const isControlledMobile = controlledMobilePane !== undefined;

    const mobilePanes: Array<{ id: ToneSplitPaneMobilePane; label: string }> = [
      { id: "first", label: resolvedFirstLabel },
      { id: "second", label: resolvedSecondLabel },
      ...(hasThird ? [{ id: "third" as const, label: resolvedThirdLabel }] : []),
    ];

    const activePaneNode =
      activeMobilePane === "first"
        ? first
        : activeMobilePane === "third" && hasThird
          ? third
          : second;
    const activePaneClassName =
      activeMobilePane === "first"
        ? firstClassName
        : activeMobilePane === "third" && hasThird
          ? thirdClassName
          : secondClassName;
    const activeTitle =
      activeMobilePane === "second"
        ? resolvedSecondLabel
        : activeMobilePane === "third"
          ? resolvedThirdLabel
          : resolvedFirstLabel;

    const handleMobileTabKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
      const currentPos = Math.max(
        0,
        mobilePanes.findIndex((p) => p.id === activeMobilePane),
      );
      const forwardKey = isRtl ? "ArrowLeft" : "ArrowRight";
      const backwardKey = isRtl ? "ArrowRight" : "ArrowLeft";
      let nextPos: number | null = null;
      if (e.key === forwardKey) {
        nextPos = (currentPos + 1) % mobilePanes.length;
      } else if (e.key === backwardKey) {
        nextPos = (currentPos - 1 + mobilePanes.length) % mobilePanes.length;
      } else if (e.key === "Home") {
        nextPos = 0;
      } else if (e.key === "End") {
        nextPos = mobilePanes.length - 1;
      }
      if (nextPos !== null) {
        e.preventDefault();
        selectMobilePane(mobilePanes[nextPos].id);
        mobileTabRefs.current[nextPos]?.focus();
      }
    };

    return (
      <div
        ref={containerRef}
        data-slot="tone-split-pane"
        data-tone-split-mobile="drilldown"
        data-tone-mobile-pane={activeMobilePane}
        className={toneCn(
          "relative flex min-h-0 min-w-0 flex-col overflow-hidden rounded-[var(--tone-radius-xl)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)]",
          className,
        )}
      >
        {showMobileHeader &&
          (isControlledMobile ? (
            activeMobilePane !== "first" && (
              <div className="flex min-h-[44px] shrink-0 items-center justify-between gap-2 border-b border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] px-2">
                <button
                  type="button"
                  onClick={() => selectMobilePane("first")}
                  className="tone-focus tone-tap-highlight-none inline-flex min-h-[44px] min-w-[44px] cursor-pointer items-center gap-1 rounded-[var(--tone-radius-md)] px-2 text-[length:var(--tone-text-sm)] font-medium text-[var(--tone-ink)] transition-colors duration-[var(--tone-dur-micro)] ease-[var(--tone-ease-out)] hover:bg-[var(--tone-bg-hover)]"
                >
                  <ChevronLeft
                    size={16}
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                    className="tone-rtl-flip"
                  />
                  <span className="truncate">{resolvedBackLabel}</span>
                </button>
                <span className="min-w-0 flex-1 truncate pe-2 text-end text-[length:var(--tone-text-sm)] font-semibold text-[var(--tone-ink)]">
                  {activeTitle}
                </span>
              </div>
            )
          ) : (
            <div
              role="tablist"
              aria-label={isZh ? "切换视图面板" : "Switch pane"}
              onKeyDown={handleMobileTabKeyDown}
              className="flex min-h-[44px] shrink-0 items-center gap-1 border-b border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] p-1"
            >
              {mobilePanes.map((pane, idx) => {
                const isActive = pane.id === activeMobilePane;
                return (
                  <button
                    key={pane.id}
                    ref={(el) => {
                      mobileTabRefs.current[idx] = el;
                    }}
                    type="button"
                    role="tab"
                    aria-selected={isActive}
                    tabIndex={isActive ? 0 : -1}
                    onClick={() => selectMobilePane(pane.id)}
                    className={toneCn(
                      "tone-focus tone-tap-highlight-none flex min-h-[44px] min-w-0 flex-1 cursor-pointer items-center justify-center rounded-[var(--tone-radius-md)] px-2.5 text-[length:var(--tone-text-sm)] transition-colors duration-[var(--tone-dur-micro)] ease-[var(--tone-ease-out)]",
                      isActive
                        ? "bg-[var(--tone-bg-surface)] font-semibold text-[var(--tone-ink)] shadow-[var(--tone-shadow-xs)]"
                        : "font-medium text-[var(--tone-ink-secondary)] hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-ink)]",
                    )}
                  >
                    <span className="truncate">{pane.label}</span>
                  </button>
                );
              })}
            </div>
          ))}

        <div
          className={toneCn(
            "tone-scrollbar min-h-0 min-w-0 flex-1 overflow-auto",
            activePaneClassName,
          )}
        >
          {activePaneNode}
        </div>
      </div>
    );
  }

  return (
    <div
      ref={containerRef}
      data-slot="tone-split-pane"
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
