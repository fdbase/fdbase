"use client";
/* @tone-ui-primitive */

import { ChevronRight } from "lucide-react";
import { LayoutGroup, motion } from "motion/react";
import * as React from "react";
import { toneCn } from "@/lib/tone-cn";
import { resolveToneLocaleDirection, type ToneLocale } from "@/lib/tone-format";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { resolveToneTransition, TONE_SPRING_SNAPPY } from "@/lib/tone-motion";
import { useToneLocale, useToneMotionMode } from "@/lib/tone-runtime";
import { TonePopover } from "@/components/ui/popover";
import { ToneCollapse } from "@/components/ui/presence";
import { ToneTooltip, ToneTooltipProvider } from "@/components/ui/tooltip";

export interface ToneSidebarNavItem {
  id: string;
  label: string;
  icon?: React.ReactNode;
  badge?: string | number;
  children?: ReadonlyArray<{ id: string; label: string; badge?: string | number }>;
}

export interface ToneSidebarNavGroup {
  label?: string;
  items: ReadonlyArray<ToneSidebarNavItem>;
}

export function ToneSidebarNav({
  groups,
  activeId,
  onSelect,
  collapsed = false,
  ariaLabel,
  locale: localeProp,
  className = "",
}: {
  groups: ReadonlyArray<ToneSidebarNavGroup>;
  activeId: string;
  onSelect: (id: string) => void;
  collapsed?: boolean;
  ariaLabel?: string;
  locale?: ToneLocale;
  className?: string;
}) {
  const locale = useToneLocale(localeProp);
  const isZh = locale === "zh" || locale === "zh-tw";
  const isRtl = resolveToneLocaleDirection(locale) === "rtl";
  const [expanded, setExpanded] = React.useState<Record<string, boolean>>(() => {
    const initial: Record<string, boolean> = {};
    for (const grp of groups) {
      for (const item of grp.items) {
        if (item.children?.some((child) => child.id === activeId)) {
          initial[item.id] = true;
        }
      }
    }
    return initial;
  });
  const [hoveredId, setHoveredId] = React.useState<string | null>(null);
  const [flyoutId, setFlyoutId] = React.useState<string | null>(null);
  const motionMode = useToneMotionMode();
  const springTx = resolveToneTransition(TONE_SPRING_SNAPPY, motionMode);
  const navId = React.useId();

  React.useEffect(() => {
    for (const grp of groups) {
      for (const item of grp.items) {
        if (item.children?.some((child) => child.id === activeId)) {
          setExpanded((prev) => (prev[item.id] ? prev : { ...prev, [item.id]: true }));
        }
      }
    }
  }, [activeId, groups]);

  const navBody = (
    <LayoutGroup id={navId}>
      <nav
        aria-label={ariaLabel ?? (isZh ? "侧边栏导航" : "Sidebar navigation")}
        onMouseLeave={() => setHoveredId(null)}
        className={toneCn("space-y-4", className)}
      >
        {groups.map((grp, gIdx) => (
          <div key={grp.label ?? gIdx} className="space-y-1">
            {grp.label && !collapsed && (
              <div className="px-2.5 pb-1 text-[length:var(--tone-text-sm)] font-medium text-[var(--tone-ink-muted)]">
                {grp.label}
              </div>
            )}
            <div className="space-y-0.5">
              {grp.items.map((item) => {
                const hasChildren = Boolean(item.children && item.children.length > 0);
                const isOpen = expanded[item.id] ?? false;
                const isActive =
                  item.id === activeId ||
                  Boolean(item.children?.some((child) => child.id === activeId));
                const isHovered = hoveredId === item.id;

                const subGroupId = `${navId}-sub-${item.id}`;
                const buttonEl = (
                  <button
                    type="button"
                    aria-label={collapsed ? item.label : undefined}
                    aria-current={item.id === activeId && !hasChildren ? "page" : undefined}
                    aria-expanded={hasChildren && !collapsed ? isOpen : undefined}
                    aria-controls={hasChildren && !collapsed ? subGroupId : undefined}
                    onMouseEnter={() => setHoveredId(item.id)}
                    onClick={() => {
                      if (hasChildren && !collapsed) {
                        setExpanded((prev) => ({ ...prev, [item.id]: !prev[item.id] }));
                      } else if (!hasChildren || !collapsed) {
                        onSelect(item.id);
                      }
                    }}
                    className={toneCn(
                      "tone-focus relative flex w-full cursor-pointer items-center rounded-[var(--tone-radius-md)] text-[length:var(--tone-text-caption)] font-medium transition-colors duration-[var(--tone-dur-micro)]",
                      collapsed
                        ? "tone-touch-target h-[calc(var(--tone-control-h)-4px)] justify-center px-0"
                        : "justify-between gap-2 px-2.5 py-[calc(var(--tone-row-py)*0.65)]",
                      isActive
                        ? "text-[var(--tone-ink)]"
                        : "text-[var(--tone-ink-secondary)] hover:text-[var(--tone-ink)]",
                    )}
                  >
                    {isActive && (
                      <motion.span
                        layoutId={`${navId}-active`}
                        transition={springTx}
                        className="tone-nav-item-active pointer-events-none absolute inset-0"
                      />
                    )}
                    {isHovered && !isActive && (
                      <motion.span
                        layoutId={`${navId}-hover`}
                        transition={springTx}
                        className="pointer-events-none absolute inset-0 rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-hover)]"
                      />
                    )}
                    <span className="relative z-10 flex min-w-0 items-center gap-2">
                      {item.icon && (
                        <span
                          className={`shrink-0 ${isActive ? "text-[var(--tone-ink)]" : "text-[var(--tone-ink-muted)]"}`}
                        >
                          {item.icon}
                        </span>
                      )}
                      {!collapsed && <span className="truncate">{item.label}</span>}
                    </span>
                    {!collapsed && (
                      <span className="relative z-10 flex shrink-0 items-center gap-1.5">
                        {item.badge !== undefined && (
                          <span className="tone-tabular inline-flex items-center rounded-[var(--tone-radius-sm)] bg-[var(--tone-bg-subtle)] px-1.5 py-0.5 text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink-secondary)]">
                            {item.badge}
                          </span>
                        )}
                        {hasChildren && (
                          <motion.span
                            animate={{ rotate: isOpen ? (isRtl ? -90 : 90) : 0 }}
                            transition={springTx}
                            className="inline-flex text-[var(--tone-ink-faint)]"
                          >
                            <ChevronRight
                              size={13}
                              strokeWidth={TONE_ICON_STROKE}
                              absoluteStrokeWidth
                              className="tone-rtl-flip"
                            />
                          </motion.span>
                        )}
                      </span>
                    )}
                  </button>
                );

                return (
                  <div key={item.id}>
                    {collapsed ? (
                      hasChildren ? (
                        <TonePopover
                          open={flyoutId === item.id}
                          onOpenChange={(nextOpen) => setFlyoutId(nextOpen ? item.id : null)}
                          side="right"
                          align="start"
                          sideOffset={10}
                          className="w-48 p-1.5"
                          trigger={buttonEl}
                        >
                          <div className="space-y-0.5">
                            <div className="px-2 py-1 text-[length:var(--tone-text-sm)] font-semibold text-[var(--tone-ink-muted)]">
                              {item.label}
                            </div>
                            {item.children!.map((sub) => {
                              const subActive = sub.id === activeId;
                              return (
                                <button
                                  key={sub.id}
                                  type="button"
                                  data-slot="sidebar-nav-item"
                                  aria-current={subActive ? "page" : undefined}
                                  onClick={() => {
                                    onSelect(sub.id);
                                    setFlyoutId(null);
                                  }}
                                  className={toneCn(
                                    "tone-focus tone-touch-target flex w-full cursor-pointer items-center justify-between gap-2 rounded-[var(--tone-radius-md)] px-2 py-1.5 text-start text-[length:var(--tone-text-sm)] transition-colors duration-[var(--tone-dur-micro)] ease-[var(--tone-ease-out)]",
                                    subActive
                                      ? "tone-nav-item-active"
                                      : "text-[var(--tone-ink-secondary)] hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-ink)]",
                                  )}
                                >
                                  <span className="truncate">{sub.label}</span>
                                  {sub.badge !== undefined && (
                                    <span className="tone-tabular text-[length:var(--tone-text-sm)] text-[var(--tone-ink-muted)]">
                                      {sub.badge}
                                    </span>
                                  )}
                                </button>
                              );
                            })}
                          </div>
                        </TonePopover>
                      ) : (
                        <ToneTooltip content={item.label} side="right">
                          {buttonEl}
                        </ToneTooltip>
                      )
                    ) : (
                      buttonEl
                    )}

                    {hasChildren && !collapsed && (
                      <ToneCollapse open={isOpen} unmountOnExit id={subGroupId}>
                        <div className="ms-4 mt-0.5 space-y-0.5 border-s border-[var(--tone-border)] ps-2.5">
                          {item.children!.map((sub) => {
                            const subActive = sub.id === activeId;
                            return (
                              <button
                                key={sub.id}
                                type="button"
                                data-slot="sidebar-nav-item"
                                aria-current={subActive ? "page" : undefined}
                                onClick={() => onSelect(sub.id)}
                                className={toneCn(
                                  "tone-focus tone-touch-target flex w-full cursor-pointer items-center justify-between gap-2 rounded-[var(--tone-radius-md)] px-2 py-[calc(var(--tone-row-py)*0.45)] text-start text-[length:var(--tone-text-sm)] transition-colors duration-[var(--tone-dur-micro)] ease-[var(--tone-ease-out)]",
                                  subActive
                                    ? "tone-nav-item-active"
                                    : "text-[var(--tone-ink-secondary)] hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-ink)]",
                                )}
                              >
                                <span className="truncate">{sub.label}</span>
                                {sub.badge !== undefined && (
                                  <span className="tone-tabular text-[length:var(--tone-text-sm)] text-[var(--tone-ink-muted)]">
                                    {sub.badge}
                                  </span>
                                )}
                              </button>
                            );
                          })}
                        </div>
                      </ToneCollapse>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        ))}
      </nav>
    </LayoutGroup>
  );

  return collapsed ? <ToneTooltipProvider>{navBody}</ToneTooltipProvider> : navBody;
}

export const SidebarNav = ToneSidebarNav;
