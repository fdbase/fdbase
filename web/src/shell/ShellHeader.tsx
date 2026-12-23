import {
  ChevronsUpDown,
  FolderKanban,
  Menu,
  PanelLeftClose,
  PanelLeftOpen,
  RefreshCw,
  Search,
  Server,
} from "lucide-react";
import { Suspense, lazy } from "react";

import { ToneMobileHeader } from "@/components/tone/mobile-header";
import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { ToneDropdownMenu, type ToneDropdownMenuItem } from "@/components/ui/dropdown-menu";
import { TONE_ICON_STROKE } from "@/components/ui/icon-constants";
import { ToneKbd } from "@/components/ui/kbd";
import { ToneTooltip } from "@/components/ui/tooltip";
import type { DesktopAppInfo, DesktopServerSummary } from "@/lib/desktop-bridge";
import { useI18n } from "@/lib/i18n";
import type { NavKey } from "@/lib/navigation";
import { isImmediateSecurityAdvisory } from "@/lib/system-update";
import { toneCn } from "@/lib/tone-cn";
import type { SpaceSummary, SystemUpdateStatus } from "@/types";

const LazyToneBanner = lazy(() =>
  import("@/components/ui/banner").then((m) => ({ default: m.ToneBanner })),
);

export interface ShellHeaderProps {
  activeNav: NavKey;
  headerTitle: string;
  currentSpace: SpaceSummary | undefined;
  showHeaderSpaceContext: boolean;
  demoMode: boolean;
  inDesktop: boolean;
  hasTopChrome: boolean;
  macDesktop: boolean;
  isApplePlatform: boolean;
  sidebarCollapsed: boolean;
  desktopAppInfo: DesktopAppInfo | null;
  desktopServer: DesktopServerSummary | null;
  spaceSwitchMenuItems: ReadonlyArray<ToneDropdownMenuItem>;
  desktopServerMenuItems: ReadonlyArray<ToneDropdownMenuItem>;
  apiError: string | null;
  workspaceLoaded: boolean;
  retryingWorkspace: boolean;
  showL2SecurityBanner: boolean;
  updateStatus: SystemUpdateStatus | null;
  deferringSecurityBanner: boolean;
  onOpenMobileNav: () => void;
  onOpenPalette: () => void;
  onToggleSidebarCollapsed: () => void;
  onDismissApiError: () => void;
  onRetryWorkspace: () => void;
  onOpenVersionSettings: () => void;
  onDeferSecurityBanner: () => void;
}

export function ShellHeader({
  activeNav,
  headerTitle,
  currentSpace,
  showHeaderSpaceContext,
  demoMode,
  inDesktop,
  hasTopChrome,
  macDesktop,
  isApplePlatform,
  sidebarCollapsed,
  desktopAppInfo,
  desktopServer,
  spaceSwitchMenuItems,
  desktopServerMenuItems,
  apiError,
  workspaceLoaded,
  retryingWorkspace,
  showL2SecurityBanner,
  updateStatus,
  deferringSecurityBanner,
  onOpenMobileNav,
  onOpenPalette,
  onToggleSidebarCollapsed,
  onDismissApiError,
  onRetryWorkspace,
  onOpenVersionSettings,
  onDeferSecurityBanner,
}: ShellHeaderProps) {
  const { toneLocale, t } = useI18n();
  const sidebarToggleLabel = sidebarCollapsed ? t("nav.expandSidebar") : t("nav.collapseSidebar");

  return (
    <>
      {/* Mobile & Tablet Sticky App Bar (< lg) */}
      <ToneMobileHeader
        title={headerTitle}
        subtitle={showHeaderSpaceContext && currentSpace ? currentSpace.name : undefined}
        align="left"
        sticky
        bordered
        safeTop
        persistViewTransition
        locale={toneLocale}
        className={toneCn("lg:hidden", macDesktop && "desktop-drag-region pl-[76px]")}
        left={
          <ToneButton
            variant="ghost"
            size="icon-lg"
            className="tone-touch-target -ml-1.5 min-h-11 min-w-11 shrink-0"
            onClick={onOpenMobileNav}
            aria-label={t("common.openMenu")}
          >
            <Menu
              className="h-[18px] w-[18px]"
              strokeWidth={TONE_ICON_STROKE}
              absoluteStrokeWidth
            />
          </ToneButton>
        }
        right={
          <ToneButton
            variant="ghost"
            size="icon-lg"
            className="tone-touch-target -mr-1.5 min-h-11 min-w-11 shrink-0"
            onClick={onOpenPalette}
            aria-label={t("nav.searchShortcut")}
          >
            <Search
              className="h-[18px] w-[18px]"
              strokeWidth={TONE_ICON_STROKE}
              absoluteStrokeWidth
            />
          </ToneButton>
        }
      />

      {/* Desktop Compact Top Bar (>= lg) — avoid duplicating TonePageHeader H1 on sub-pages */}
      <header
        className={toneCn(
          "hidden h-12 shrink-0 items-center justify-between gap-4 border-b border-[var(--tone-border)] bg-[var(--tone-bg)] px-5 lg:flex xl:px-6",
          inDesktop && "desktop-drag-region",
        )}
      >
        <div className="flex min-w-0 items-center gap-2.5">
          <ToneTooltip content={sidebarToggleLabel} side="bottom">
            <ToneButton
              variant="ghost"
              size="icon-sm"
              onClick={onToggleSidebarCollapsed}
              aria-label={sidebarToggleLabel}
            >
              {sidebarCollapsed ? (
                <PanelLeftOpen
                  className="h-4 w-4"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
              ) : (
                <PanelLeftClose
                  className="h-4 w-4"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
              )}
            </ToneButton>
          </ToneTooltip>
          {activeNav === "hub" && (
            <>
              <h1 className="truncate text-[length:var(--tone-text-base)] font-semibold tracking-[var(--tone-tracking-heading)] text-[var(--tone-ink)]">
                {headerTitle}
              </h1>
              {demoMode && <ToneBadge tone="warning">{t("common.demoMode")}</ToneBadge>}
            </>
          )}
          {showHeaderSpaceContext && currentSpace && (
            <ToneDropdownMenu
              side="bottom"
              align="start"
              locale={toneLocale}
              mobileTitle={t("nav.switchSpace")}
              items={spaceSwitchMenuItems}
              trigger={
                <ToneButton
                  variant="ghost"
                  size="xs"
                  aria-label={t("nav.switchSpace")}
                  className="max-w-[220px] gap-1.5 font-normal text-[var(--tone-ink-secondary)] hover:text-[var(--tone-ink)]"
                >
                  <FolderKanban
                    className="h-3.5 w-3.5 shrink-0 text-[var(--tone-ink-muted)]"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                    aria-hidden="true"
                  />
                  <span className="truncate">{currentSpace.name}</span>
                  <ChevronsUpDown
                    className="h-3 w-3 shrink-0 text-[var(--tone-ink-muted)]"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                    aria-hidden="true"
                  />
                </ToneButton>
              }
            />
          )}
        </div>

        <div className="flex items-center gap-2">
          {inDesktop && !hasTopChrome && (
            <ToneDropdownMenu
              side="bottom"
              align="end"
              locale={toneLocale}
              mobileTitle={t("desktop.switchServer")}
              items={desktopServerMenuItems}
              trigger={
                <ToneButton
                  variant="ghost"
                  size="sm"
                  aria-label={t("desktop.switchServer")}
                  className="desktop-no-drag max-w-[200px] gap-1.5 font-normal text-[var(--tone-ink-secondary)] hover:text-[var(--tone-ink)]"
                >
                  <Server
                    className="h-3.5 w-3.5 shrink-0 text-[var(--tone-ink-muted)]"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                    aria-hidden="true"
                  />
                  <span className="truncate">
                    {desktopAppInfo?.serverAlias ||
                      desktopServer?.alias ||
                      desktopServer?.brandName ||
                      desktopServer?.name ||
                      t("desktop.switchServer")}
                  </span>
                  <ChevronsUpDown
                    className="h-3 w-3 shrink-0 text-[var(--tone-ink-muted)]"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                    aria-hidden="true"
                  />
                </ToneButton>
              }
            />
          )}
          <ToneButton
            variant="secondary"
            size="sm"
            onClick={onOpenPalette}
            aria-label={t("nav.searchShortcut")}
            className="tone-pressable w-56 justify-between px-2.5 font-normal text-[var(--tone-ink-muted)] hover:text-[var(--tone-ink)]"
          >
            <span className="flex min-w-0 items-center gap-2">
              <Search
                className="h-3.5 w-3.5 shrink-0"
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
              />
              <span className="truncate">{t("nav.searchShortcut")}</span>
            </span>
            <ToneKbd>{isApplePlatform ? "⌘K" : "Ctrl+K"}</ToneKbd>
          </ToneButton>
        </div>
      </header>

      {apiError && !(activeNav === "spaces" && !currentSpace && workspaceLoaded) && (
        <Suspense fallback={null}>
          <LazyToneBanner
            tone="warning"
            locale={toneLocale}
            title={t("nav.disconnectedTitle")}
            dismissible
            onDismiss={onDismissApiError}
            className="border-t-0"
            action={
              <ToneButton
                variant="secondary"
                size="xs"
                loading={retryingWorkspace}
                onClick={onRetryWorkspace}
              >
                <RefreshCw
                  className="h-3.5 w-3.5"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
                {t("nav.retryConnect")}
              </ToneButton>
            }
          >
            {apiError}
          </LazyToneBanner>
        </Suspense>
      )}

      {showL2SecurityBanner && updateStatus && (
        <Suspense fallback={null}>
          <LazyToneBanner
            tone="destructive"
            variant="accent"
            locale={toneLocale}
            className="border-t-0"
            title={
              updateStatus.current_yanked
                ? t("update.banner.yankedTitle", {
                    version: updateStatus.current_version.replace(/^v/i, ""),
                  })
                : t("update.banner.cveTitle", {
                    version: (updateStatus.latest_version || updateStatus.current_version).replace(
                      /^v/i,
                      "",
                    ),
                  })
            }
            action={
              <div className="flex flex-wrap items-center gap-2">
                <ToneButton variant="secondary" size="xs" onClick={onOpenVersionSettings}>
                  {t("update.banner.viewDetails")}
                </ToneButton>
                <ToneButton
                  variant="ghost"
                  size="xs"
                  loading={deferringSecurityBanner}
                  onClick={onDeferSecurityBanner}
                >
                  {t("update.banner.defer24h")}
                </ToneButton>
              </div>
            }
          >
            {updateStatus.current_yanked
              ? updateStatus.yank_reason?.trim()
                ? t("update.banner.yankedDesc", { reason: updateStatus.yank_reason.trim() })
                : t("update.banner.yankedDescDefault")
              : t("update.banner.cveDesc", {
                  advisories: (updateStatus.advisories ?? [])
                    .filter(isImmediateSecurityAdvisory)
                    .map((a) => a.cve || a.id)
                    .filter(Boolean)
                    .join(", "),
                })}
          </LazyToneBanner>
        </Suspense>
      )}
    </>
  );
}
