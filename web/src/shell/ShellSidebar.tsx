import {
  Blocks,
  ChevronsUpDown,
  FolderKanban,
  MessageSquarePlus,
  Plus,
  Shield,
} from "lucide-react";
import { useMemo } from "react";

import { FdbaseMark } from "@/components/FdbaseMark";
import { ToneAvatar } from "@/components/ui/avatar";
import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { ToneDropdownMenu, type ToneDropdownMenuItem } from "@/components/ui/dropdown-menu";
import { ToneHoverHighlight, type ToneHoverHighlightItem } from "@/components/ui/hover-highlight";
import { TONE_ICON_STROKE } from "@/components/ui/icon-constants";
import { ToneSeparator } from "@/components/ui/separator";
import { ToneSidebarNav, type ToneSidebarNavGroup } from "@/components/ui/sidebar-nav";
import { ToneTooltip } from "@/components/ui/tooltip";
import { useI18n } from "@/lib/i18n";
import type { NavKey } from "@/lib/navigation";
import { toneCn } from "@/lib/tone-cn";
import { resolveSlotLabel } from "@/shell/builtin-plugins";
import {
  type ShellNavBadgeContext,
  type ShellSlotEntry,
  useShellCapabilities,
} from "@/shell/plugin-registry";
import type { AuthMeResponse, SpaceSummary, SystemInfo } from "@/types";

export interface ShellSidebarProps {
  inSheet?: boolean;
  collapsed?: boolean;
  activeNav: NavKey;
  routeTargetId: string | null;
  workspaceSlots: ReadonlyArray<ShellSlotEntry>;
  opsSlots: ReadonlyArray<ShellSlotEntry>;
  routeSlots: ReadonlyArray<ShellSlotEntry>;
  spaces: SpaceSummary[];
  selectedSpaceSlug: string;
  auth: AuthMeResponse | null;
  sysInfo: SystemInfo | null;
  canReadSystemInfo: boolean;
  appVersionDisplay: string;
  badgeContext: ShellNavBadgeContext;
  accountMenuItems: ReadonlyArray<ToneDropdownMenuItem>;
  onNavigate: (nav: NavKey, opts?: { spaceSlug?: string; target?: string | null }) => void;
  onCloseMobileNav: () => void;
  onOpenCreateSpace: () => void;
  onOpenFeedback?: () => void;
}

function getSlotIcon(entry: ShellSlotEntry) {
  return entry.iconComponent ?? Blocks;
}

export function ShellSidebar({
  inSheet = false,
  collapsed = false,
  activeNav,
  routeTargetId,
  workspaceSlots,
  opsSlots,
  routeSlots,
  spaces,
  selectedSpaceSlug,
  auth,
  sysInfo,
  canReadSystemInfo,
  appVersionDisplay,
  badgeContext,
  accountMenuItems,
  onNavigate,
  onCloseMobileNav,
  onOpenCreateSpace,
  onOpenFeedback,
}: ShellSidebarProps) {
  const { locale, toneLocale, brandName, t } = useI18n();
  const shellCapabilities = useShellCapabilities();
  const compact = !inSheet && collapsed;
  const displayName = auth?.user.display_name || auth?.user.username || brandName;
  const secondaryLabel = auth?.org.name || (sysInfo?.version ?? "");
  const isAccountSecurityActive = activeNav === "settings" && routeTargetId === "account";
  const { pendingApprovalsCount, showL0UpdateDot, hasSecurityUpdateAlert } = badgeContext;

  const resolveSpaceSwitchNav = (): NavKey => {
    const spacesFallback: NavKey = routeSlots.some((r) => r.navKey === "spaces")
      ? "spaces"
      : shellCapabilities.defaultNav;
    const route = routeSlots.find((r) => r.navKey === activeNav);
    if (route && route.keepNavOnSpaceSwitch === false) return spacesFallback;
    if (activeNav === "settings" || activeNav === "approvals" || activeNav === "dashboard") {
      return spacesFallback;
    }
    return activeNav;
  };

  const primaryNavGroups = useMemo<ReadonlyArray<ToneSidebarNavGroup>>(
    () => [
      {
        label: t("nav.group.workspace"),
        items: workspaceSlots.map((entry) => {
          const Icon = getSlotIcon(entry);
          const key = (entry.navKey ?? entry.id) as NavKey;
          return {
            id: key,
            label: resolveSlotLabel(entry, locale, t),
            icon: <Icon className="h-4 w-4" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />,
          };
        }),
      },
      {
        label: t("nav.group.operations"),
        items: opsSlots.map((entry) => {
          const Icon = getSlotIcon(entry);
          const key = (entry.navKey ?? entry.id) as NavKey;
          return {
            id: key,
            label: resolveSlotLabel(entry, locale, t),
            icon: <Icon className="h-4 w-4" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />,
            badge: entry.resolveBadgeCount?.(badgeContext),
          };
        }),
      },
    ],
    [badgeContext, locale, opsSlots, t, workspaceSlots],
  );

  const workspaceHighlightItems = useMemo<ReadonlyArray<ToneHoverHighlightItem>>(
    () =>
      workspaceSlots.map((entry) => {
        const Icon = getSlotIcon(entry);
        const key = (entry.navKey ?? entry.id) as NavKey;
        return {
          id: key,
          label: resolveSlotLabel(entry, locale, t),
          icon: <Icon className="h-4 w-4" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />,
        };
      }),
    [locale, t, workspaceSlots],
  );

  const opsHighlightItems = useMemo<ReadonlyArray<ToneHoverHighlightItem>>(
    () =>
      opsSlots.map((entry) => {
        const Icon = getSlotIcon(entry);
        const key = (entry.navKey ?? entry.id) as NavKey;
        return {
          id: key,
          label: resolveSlotLabel(entry, locale, t),
          icon: <Icon className="h-4 w-4" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />,
          badge:
            key === "approvals" && pendingApprovalsCount > 0 ? (
              <ToneBadge tone="neutral" className="tone-tabular">
                {pendingApprovalsCount}
              </ToneBadge>
            ) : key === "settings" && showL0UpdateDot ? (
              <span
                role="status"
                aria-label={
                  hasSecurityUpdateAlert
                    ? t("update.indicator.securityAria")
                    : t("update.indicator.aria")
                }
                title={
                  hasSecurityUpdateAlert
                    ? t("update.indicator.securityAria")
                    : t("update.indicator.aria")
                }
                className={toneCn(
                  "inline-block h-2 w-2 shrink-0 rounded-full",
                  hasSecurityUpdateAlert ? "bg-[var(--tone-danger)]" : "bg-[var(--tone-accent)]",
                )}
              />
            ) : undefined,
        };
      }),
    [hasSecurityUpdateAlert, locale, opsSlots, pendingApprovalsCount, showL0UpdateDot, t],
  );

  const spaceHighlightItems = useMemo<ReadonlyArray<ToneHoverHighlightItem>>(
    () =>
      spaces.map((space) => ({
        id: space.slug,
        label: space.name,
        icon: (
          <FolderKanban className="h-4 w-4" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
        ),
      })),
    [spaces],
  );

  const spaceNavGroups = useMemo<ReadonlyArray<ToneSidebarNavGroup>>(
    () => [
      {
        items: spaces.map((space) => ({
          id: space.slug,
          label: space.name,
          icon: compact ? (
            <span
              aria-hidden="true"
              className="inline-flex h-5 w-5 items-center justify-center rounded-[var(--tone-radius-sm)] bg-[var(--tone-bg-subtle)] text-[length:var(--tone-text-xs)] font-semibold text-[var(--tone-ink)]"
            >
              {(space.name || space.slug).trim().slice(0, 1).toUpperCase()}
            </span>
          ) : (
            <FolderKanban className="h-4 w-4" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
          ),
        })),
      },
    ],
    [compact, spaces],
  );

  if (inSheet) {
    return (
      <div className="flex h-full min-h-0 min-w-0 flex-1 flex-col">
        <div className="tone-no-scrollbar min-h-0 flex-1 space-y-4 overflow-y-auto">
          <nav aria-label={t("nav.ariaLabel")} className="space-y-4">
            <div className="space-y-1">
              <div className="px-2.5 pb-0.5 text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink-muted)]">
                {t("nav.group.workspace")}
              </div>
              <div className="space-y-0.5">
                {workspaceSlots.map((entry) => {
                  const Icon = getSlotIcon(entry);
                  const key = (entry.navKey ?? entry.id) as NavKey;
                  const label = resolveSlotLabel(entry, locale, t);
                  const isActive = activeNav === key;
                  return (
                    <ToneButton
                      key={key}
                      variant="ghost"
                      size="md"
                      aria-current={isActive ? "page" : undefined}
                      onClick={() => {
                        onNavigate(key);
                        onCloseMobileNav();
                      }}
                      className={toneCn(
                        "min-h-11 w-full justify-start gap-2.5 px-2.5 font-medium",
                        isActive
                          ? "bg-[var(--tone-bg-selected)] text-[var(--tone-ink)] hover:bg-[var(--tone-bg-selected)]"
                          : "text-[var(--tone-ink-secondary)] hover:text-[var(--tone-ink)]",
                      )}
                    >
                      <Icon
                        className={toneCn(
                          "h-4 w-4 shrink-0",
                          isActive ? "text-[var(--tone-ink)]" : "text-[var(--tone-ink-muted)]",
                        )}
                        strokeWidth={TONE_ICON_STROKE}
                        absoluteStrokeWidth
                      />
                      <span className="min-w-0 flex-1 truncate text-left">{label}</span>
                    </ToneButton>
                  );
                })}
              </div>
            </div>

            <div className="space-y-1">
              <div className="px-2.5 pb-0.5 text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink-muted)]">
                {t("nav.group.operations")}
              </div>
              <div className="space-y-0.5">
                {opsSlots.map((entry) => {
                  const Icon = getSlotIcon(entry);
                  const key = (entry.navKey ?? entry.id) as NavKey;
                  const label = resolveSlotLabel(entry, locale, t);
                  const isActive =
                    key === "settings"
                      ? activeNav === "settings" && !isAccountSecurityActive
                      : activeNav === key;
                  const badge =
                    key === "approvals" && pendingApprovalsCount > 0
                      ? pendingApprovalsCount
                      : undefined;
                  return (
                    <ToneButton
                      key={key}
                      variant="ghost"
                      size="md"
                      aria-current={isActive ? "page" : undefined}
                      onClick={() => {
                        onNavigate(key);
                        onCloseMobileNav();
                      }}
                      className={toneCn(
                        "min-h-11 w-full justify-between gap-2 px-2.5 font-medium",
                        isActive
                          ? "bg-[var(--tone-bg-selected)] text-[var(--tone-ink)] hover:bg-[var(--tone-bg-selected)]"
                          : "text-[var(--tone-ink-secondary)] hover:text-[var(--tone-ink)]",
                      )}
                    >
                      <span className="flex min-w-0 flex-1 items-center gap-2.5">
                        <Icon
                          className={toneCn(
                            "h-4 w-4 shrink-0",
                            isActive ? "text-[var(--tone-ink)]" : "text-[var(--tone-ink-muted)]",
                          )}
                          strokeWidth={TONE_ICON_STROKE}
                          absoluteStrokeWidth
                        />
                        <span className="min-w-0 truncate text-left">{label}</span>
                      </span>
                      {badge !== undefined ? (
                        <ToneBadge tone="neutral" className="tone-tabular shrink-0">
                          {badge}
                        </ToneBadge>
                      ) : key === "settings" && showL0UpdateDot ? (
                        <span
                          role="status"
                          aria-label={
                            hasSecurityUpdateAlert
                              ? t("update.indicator.securityAria")
                              : t("update.indicator.aria")
                          }
                          className={toneCn(
                            "inline-block h-2 w-2 shrink-0 rounded-full",
                            hasSecurityUpdateAlert
                              ? "bg-[var(--tone-danger)]"
                              : "bg-[var(--tone-accent)]",
                          )}
                        />
                      ) : null}
                    </ToneButton>
                  );
                })}
                <ToneButton
                  variant="ghost"
                  size="md"
                  aria-current={isAccountSecurityActive ? "page" : undefined}
                  onClick={() => {
                    onNavigate("settings", { target: "account" });
                    onCloseMobileNav();
                  }}
                  className={toneCn(
                    "min-h-11 w-full justify-start gap-2.5 px-2.5 font-medium",
                    isAccountSecurityActive
                      ? "bg-[var(--tone-bg-selected)] text-[var(--tone-ink)] hover:bg-[var(--tone-bg-selected)]"
                      : "text-[var(--tone-ink-secondary)] hover:text-[var(--tone-ink)]",
                  )}
                >
                  <Shield
                    className={toneCn(
                      "h-4 w-4 shrink-0",
                      isAccountSecurityActive
                        ? "text-[var(--tone-ink)]"
                        : "text-[var(--tone-ink-muted)]",
                    )}
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                  <span className="min-w-0 flex-1 truncate text-left">
                    {t("nav.accountSecurity")}
                  </span>
                </ToneButton>
              </div>
            </div>
          </nav>

          <ToneSeparator />

          <div className="space-y-1">
            <div className="flex items-center justify-between px-2.5">
              <span className="text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink-muted)]">
                {t("nav.vault")}
              </span>
              <ToneButton
                variant="ghost"
                size="icon-sm"
                className="tone-touch-target min-h-11 min-w-11 -mr-2"
                onClick={onOpenCreateSpace}
                aria-label={t("nav.newSpace")}
              >
                <Plus className="h-4 w-4" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
              </ToneButton>
            </div>
            {spaces.length > 0 && (
              <div className="space-y-0.5">
                {spaces.map((space) => {
                  const isSpaceActive = space.slug === selectedSpaceSlug;
                  return (
                    <ToneButton
                      key={space.slug}
                      variant="ghost"
                      size="md"
                      aria-current={isSpaceActive ? "true" : undefined}
                      onClick={() => {
                        onNavigate(resolveSpaceSwitchNav(), { spaceSlug: space.slug });
                        onCloseMobileNav();
                      }}
                      className={toneCn(
                        "min-h-11 w-full justify-start gap-2.5 px-2.5 font-medium",
                        isSpaceActive
                          ? "bg-[var(--tone-bg-selected)] text-[var(--tone-ink)] hover:bg-[var(--tone-bg-selected)]"
                          : "text-[var(--tone-ink-secondary)] hover:text-[var(--tone-ink)]",
                      )}
                    >
                      <FolderKanban
                        className={toneCn(
                          "h-4 w-4 shrink-0",
                          isSpaceActive ? "text-[var(--tone-ink)]" : "text-[var(--tone-ink-muted)]",
                        )}
                        strokeWidth={TONE_ICON_STROKE}
                        absoluteStrokeWidth
                      />
                      <span className="min-w-0 flex-1 truncate text-left">{space.name}</span>
                    </ToneButton>
                  );
                })}
              </div>
            )}
          </div>
        </div>

        <div className="mt-3 shrink-0 space-y-2.5 pt-1">
          <ToneSeparator />
          <ToneDropdownMenu
            side="top"
            align="start"
            locale={toneLocale}
            mobileTitle={t("nav.accountMenu")}
            items={accountMenuItems}
            className="w-full"
            trigger={
              <ToneButton
                variant="ghost"
                size="md"
                aria-label={t("nav.accountMenu")}
                className="min-h-11 h-auto w-full justify-between gap-2 px-2.5 py-2 font-normal"
              >
                <span className="flex min-w-0 items-center gap-2.5 text-left">
                  <ToneAvatar name={displayName} size="sm" locale={toneLocale} />
                  <span className="min-w-0">
                    <span className="block truncate text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink)]">
                      {displayName}
                    </span>
                    {secondaryLabel && (
                      <span className="block truncate text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                        {secondaryLabel}
                      </span>
                    )}
                  </span>
                </span>
                <ChevronsUpDown
                  className="h-3.5 w-3.5 shrink-0 text-[var(--tone-ink-muted)]"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
              </ToneButton>
            }
          />
        </div>
      </div>
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col">
      <div className="mb-3 shrink-0">
        {compact ? (
          <ToneTooltip content={t("nav.goHome", { brand: brandName })} side="right">
            <ToneButton
              variant="ghost"
              size="md"
              onClick={() => onNavigate(shellCapabilities.defaultNav)}
              aria-label={t("nav.goHome", { brand: brandName })}
              className="tone-pressable h-auto w-full justify-center px-0 py-1 font-normal"
            >
              <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] text-[var(--tone-ink)]">
                <FdbaseMark size={18} animated />
              </span>
            </ToneButton>
          </ToneTooltip>
        ) : (
          <ToneButton
            variant="ghost"
            size="md"
            onClick={() => onNavigate(shellCapabilities.defaultNav)}
            aria-label={t("nav.goHome", { brand: brandName })}
            className="tone-pressable h-auto w-full justify-start gap-2.5 px-2 py-1 font-normal"
          >
            <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] text-[var(--tone-ink)]">
              <FdbaseMark size={18} animated />
            </span>
            <span className="min-w-0 truncate text-[length:var(--tone-text-caption)] font-semibold tracking-[var(--tone-tracking-heading)] text-[var(--tone-ink)]">
              {brandName}
            </span>
          </ToneButton>
        )}
      </div>

      <div className="tone-no-scrollbar min-h-0 flex-1 overflow-y-auto">
        {compact ? (
          <ToneSidebarNav
            groups={primaryNavGroups}
            activeId={activeNav}
            onSelect={(id) => {
              onNavigate(id as NavKey);
              onCloseMobileNav();
            }}
            collapsed
            ariaLabel={t("nav.ariaLabel")}
            locale={toneLocale}
          />
        ) : (
          <nav aria-label={t("nav.ariaLabel")} className="space-y-4">
            <div className="space-y-1">
              <div className="px-2.5 pb-0.5 text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink-muted)]">
                {t("nav.group.workspace")}
              </div>
              <ToneHoverHighlight
                items={workspaceHighlightItems}
                activeId={activeNav}
                showActiveIndicator
                ariaLabel={t("nav.group.workspace")}
                onSelect={(id) => {
                  onNavigate(id as NavKey);
                  onCloseMobileNav();
                }}
              />
            </div>

            <div className="space-y-1">
              <div className="px-2.5 pb-0.5 text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink-muted)]">
                {t("nav.group.operations")}
              </div>
              <ToneHoverHighlight
                items={opsHighlightItems}
                activeId={isAccountSecurityActive ? "" : activeNav}
                showActiveIndicator
                ariaLabel={t("nav.group.operations")}
                onSelect={(id) => {
                  onNavigate(id as NavKey);
                  onCloseMobileNav();
                }}
              />
            </div>
          </nav>
        )}

        <ToneSeparator className="my-3.5" />

        <div>
          {compact ? (
            <div className="mb-1.5 flex justify-center">
              <ToneTooltip content={t("nav.newSpace")} side="right">
                <ToneButton
                  variant="ghost"
                  size="icon-sm"
                  className="tone-touch-target tone-pressable"
                  onClick={onOpenCreateSpace}
                  aria-label={t("nav.newSpace")}
                >
                  <Plus
                    className="h-3.5 w-3.5"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                </ToneButton>
              </ToneTooltip>
            </div>
          ) : (
            <div className="mb-1.5 flex items-center justify-between px-2">
              <span className="text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink-muted)]">
                {t("nav.vault")}
              </span>
              <ToneTooltip content={t("nav.newSpace")} side="right">
                <ToneButton
                  variant="ghost"
                  size="icon-sm"
                  className="tone-touch-target tone-pressable"
                  onClick={onOpenCreateSpace}
                  aria-label={t("nav.newSpace")}
                >
                  <Plus
                    className="h-3.5 w-3.5"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                </ToneButton>
              </ToneTooltip>
            </div>
          )}

          {spaces.length > 0 &&
            (compact ? (
              <ToneSidebarNav
                groups={spaceNavGroups}
                activeId={selectedSpaceSlug}
                onSelect={(slug) => {
                  onNavigate(resolveSpaceSwitchNav(), { spaceSlug: slug });
                  onCloseMobileNav();
                }}
                collapsed
                ariaLabel={t("nav.vault")}
                locale={toneLocale}
              />
            ) : (
              <ToneHoverHighlight
                items={spaceHighlightItems}
                activeId={selectedSpaceSlug}
                showActiveIndicator
                ariaLabel={t("nav.vault")}
                onSelect={(slug) => {
                  onNavigate(resolveSpaceSwitchNav(), { spaceSlug: slug });
                  onCloseMobileNav();
                }}
              />
            ))}
        </div>
      </div>

      {/* Slim Bottom Account & Preferences Popover */}
      <div className="mt-2.5 shrink-0 space-y-2">
        <ToneSeparator />
        {onOpenFeedback && (
          <ToneTooltip content={t("feedback.navButton")} side="right" disabled={!compact}>
            <ToneButton
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => {
                onOpenFeedback();
                onCloseMobileNav();
              }}
              aria-label={t("feedback.navButton")}
              className={toneCn(
                "w-full text-[var(--tone-ink-secondary)] hover:text-[var(--tone-ink)]",
                compact ? "justify-center px-0" : "justify-start gap-2 px-2",
              )}
            >
              <MessageSquarePlus
                className="h-3.5 w-3.5 shrink-0"
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
              />
              {!compact && (
                <span className="truncate text-[length:var(--tone-text-xs)]">
                  {t("feedback.navButton")}
                </span>
              )}
            </ToneButton>
          </ToneTooltip>
        )}
        <ToneDropdownMenu
          side="top"
          align="start"
          locale={toneLocale}
          mobileTitle={t("nav.accountMenu")}
          items={accountMenuItems}
          className="w-full"
          trigger={
            <ToneButton
              variant="ghost"
              size="md"
              aria-label={t("nav.accountMenu")}
              className={toneCn(
                "h-auto w-full py-1.5 font-normal",
                compact ? "justify-center px-0" : "justify-between gap-2 px-2",
              )}
            >
              <span className="flex min-w-0 items-center gap-2.5 text-left">
                <ToneAvatar name={displayName} size="sm" locale={toneLocale} />
                {!compact && (
                  <span className="min-w-0">
                    <span className="block truncate text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink)]">
                      {displayName}
                    </span>
                    {secondaryLabel && (
                      <span className="block truncate text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                        {secondaryLabel}
                      </span>
                    )}
                  </span>
                )}
              </span>
              {!compact && (
                <ChevronsUpDown
                  className="h-3.5 w-3.5 shrink-0 text-[var(--tone-ink-muted)]"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
              )}
            </ToneButton>
          }
        />
        {!compact && (
          <div className="flex items-center justify-between gap-2 px-2 pt-0.5">
            {appVersionDisplay ? (
              canReadSystemInfo ? (
                <button
                  type="button"
                  onClick={() => {
                    onNavigate("settings", { target: "version" });
                    onCloseMobileNav();
                  }}
                  title={t("update.footer.versionTooltip")}
                  className="tone-focus inline-flex items-center gap-1.5 rounded-[var(--tone-radius-sm)] font-mono text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)] transition-colors duration-[var(--tone-dur-micro)] hover:text-[var(--tone-ink)]"
                >
                  <span className="tone-tabular">v{appVersionDisplay}</span>
                </button>
              ) : (
                <span className="tone-tabular font-mono text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                  v{appVersionDisplay}
                </span>
              )
            ) : (
              <span />
            )}
            <a
              href="https://fdbase.com"
              target="_blank"
              rel="noopener noreferrer"
              className="truncate text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)] transition-colors duration-[var(--tone-dur-micro)] hover:text-[var(--tone-ink)]"
            >
              Powered by FDBase
            </a>
          </div>
        )}
      </div>
    </div>
  );
}
