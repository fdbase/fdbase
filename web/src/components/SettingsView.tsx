import {
  Activity,
  ArrowUpRight,
  BarChart3,
  Building2,
  Cpu,
  FileSearch,
  GitBranch,
  HardDrive,
  MessageSquare,
  Mic,
  RefreshCw,
  Server,
  Shield,
  UserCircle2,
  Users,
} from "lucide-react";
import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from "react";

import { api, isAbortError } from "@/api";
import { TonePageHeader } from "@/components/tone/page-header";
import { ToneAlert } from "@/components/ui/alert";
import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneSelect, type ToneSelectOption } from "@/components/ui/select";
import { ToneSkeleton } from "@/components/ui/skeleton";
import { useOpsT } from "@/lib/api-ops";
import { apiSettingsOps, type OpsHealthOverview } from "@/lib/api-settings-ops";
import { useI18n } from "@/lib/i18n";
import type { FdbNavigateHandler } from "@/lib/navigation";
import { toneCn } from "@/lib/tone-cn";
import type {
  AuthMeResponse,
  AuthOrg,
  AuthUser,
  ModelAlias,
  ModelProvider,
  SpaceSummary,
} from "@/types";

const LazySettingsIntelligenceGateway = lazy(() =>
  import("./SettingsIntelligenceGateway").then((mod) => ({
    default: mod.SettingsIntelligenceGateway,
  })),
);
const LazySettingsIntelligenceRuntimes = lazy(() =>
  import("./SettingsIntelligenceRuntimes").then((mod) => ({
    default: mod.SettingsIntelligenceRuntimes,
  })),
);
const LazySettingsIntelligenceRouting = lazy(() =>
  import("./SettingsIntelligenceRouting").then((mod) => ({
    default: mod.SettingsIntelligenceRouting,
  })),
);
const LazySettingsUsageTab = lazy(() =>
  import("./settings/SettingsUsageTab").then((mod) => ({ default: mod.SettingsUsageTab })),
);
const LazySettingsChannelsTab = lazy(() =>
  import("./SettingsChannelsTab").then((mod) => ({ default: mod.SettingsChannelsTab })),
);
const LazySettingsTeamTab = lazy(() =>
  import("./settings/SettingsTeamTab").then((mod) => ({ default: mod.SettingsTeamTab })),
);
const LazySettingsAuditTab = lazy(() =>
  import("./settings/SettingsAuditTab").then((mod) => ({ default: mod.SettingsAuditTab })),
);
const LazySettingsOpsTab = lazy(() =>
  import("./SettingsOpsTab").then((mod) => ({ default: mod.SettingsOpsTab })),
);
const LazySettingsWorkspaceTab = lazy(() =>
  import("./settings/SettingsWorkspaceTab").then((mod) => ({
    default: mod.SettingsWorkspaceTab,
  })),
);
const LazyAccountSecurityView = lazy(() =>
  import("./AccountSecurityView").then((mod) => ({ default: mod.AccountSecurityView })),
);

export interface SettingsViewProps {
  auth: AuthMeResponse | null;
  authDisabled: boolean;
  spaces?: SpaceSummary[];
  onSignOut: () => void;
  onProvidersChanged?: (count: number) => void;
  onOrgUpdated?: (org: AuthOrg) => void;
  onUserUpdated?: (user: AuthUser) => void;
  onNavigateUri?: FdbNavigateHandler;
  initialTargetId?: string;
  initialTabQuery?: string;
}

export type SettingsTab =
  | "gateway"
  | "engines"
  | "aliases"
  | "usage"
  | "channels"
  | "team"
  | "audit"
  | "ops"
  | "workspace"
  | "account";

function resolveInitialTab(targetId?: string, tabQuery?: string): SettingsTab {
  const candidate = tabQuery || targetId;
  if (candidate === "routing") return "aliases";
  if (
    candidate === "gateway" ||
    candidate === "engines" ||
    candidate === "aliases" ||
    candidate === "usage" ||
    candidate === "channels" ||
    candidate === "team" ||
    candidate === "audit" ||
    candidate === "ops" ||
    candidate === "workspace" ||
    candidate === "account"
  ) {
    return candidate;
  }
  return "gateway";
}

interface NavGroup {
  id: string;
  label: string;
  items: Array<{
    value: SettingsTab;
    label: string;
    icon: typeof Cpu;
    badge?: string;
  }>;
}

function PanelFallback() {
  return (
    <div className="space-y-4 rounded-[var(--tone-radius-lg)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] p-5">
      <ToneSkeleton variant="text" className="h-5 w-40" />
      <ToneSkeleton variant="text" className="h-12 w-full" />
      <ToneSkeleton variant="text" className="h-12 w-full" />
    </div>
  );
}

export function SettingsView({
  auth,
  authDisabled,
  spaces: sharedSpaces,
  onSignOut,
  onProvidersChanged,
  onOrgUpdated,
  onUserUpdated,
  onNavigateUri,
  initialTargetId,
  initialTabQuery,
}: SettingsViewProps) {
  const { locale, t } = useI18n();
  const isZh = locale === "zh-CN";
  const tOps = useOpsT();

  const tRef = useRef(t);
  useEffect(() => {
    tRef.current = t;
  }, [t]);
  const onProvidersChangedRef = useRef(onProvidersChanged);
  useEffect(() => {
    onProvidersChangedRef.current = onProvidersChanged;
  }, [onProvidersChanged]);

  const initialKey = `${initialTargetId ?? ""}|${initialTabQuery ?? ""}`;
  const [tabOverride, setTabOverride] = useState<{
    forKey: string;
    tab: SettingsTab;
  } | null>(null);
  const [enginesRefreshTick, setEnginesRefreshTick] = useState(0);
  const [channelsRefreshTick, setChannelsRefreshTick] = useState(0);
  const [teamRefreshTick, setTeamRefreshTick] = useState(0);
  const [auditRefreshTick, setAuditRefreshTick] = useState(0);
  const [usageRefreshTick, setUsageRefreshTick] = useState(0);
  const [opsRefreshTick, setOpsRefreshTick] = useState(0);
  const [accountRefreshTick, setAccountRefreshTick] = useState(0);

  const [providers, setProviders] = useState<ModelProvider[]>([]);
  const [aliases, setAliases] = useState<ModelAlias[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [healthOverview, setHealthOverview] = useState<OpsHealthOverview | null>(null);

  const savedOrgCurrency = auth?.org.base_currency || "USD";
  const canEditOrgPrefs =
    authDisabled || auth?.user.role === "owner" || auth?.user.role === "admin";
  const isOpcMode = Boolean(auth && auth.org.mode === "opc");
  const showTeamTab = canEditOrgPrefs && !isOpcMode;

  const rawActiveTab: SettingsTab =
    tabOverride && tabOverride.forKey === initialKey
      ? tabOverride.tab
      : resolveInitialTab(initialTargetId, initialTabQuery);

  const activeTab: SettingsTab = (() => {
    if (
      !canEditOrgPrefs &&
      (rawActiveTab === "team" ||
        rawActiveTab === "audit" ||
        rawActiveTab === "ops" ||
        rawActiveTab === "workspace")
    ) {
      return "account";
    }
    if (rawActiveTab === "team" && isOpcMode) {
      return "workspace";
    }
    return rawActiveTab;
  })();

  const setActiveTab = useCallback(
    (next: SettingsTab) => {
      setTabOverride({ forKey: initialKey, tab: next });
    },
    [initialKey],
  );

  const applyGatewayResults = useCallback(
    (
      providersRes: PromiseSettledResult<ModelProvider[]>,
      aliasesRes: PromiseSettledResult<ModelAlias[]>,
    ) => {
      if (providersRes.status === "fulfilled") {
        setProviders(providersRes.value);
        onProvidersChangedRef.current?.(providersRes.value.length);
      } else if (!isAbortError(providersRes.reason)) {
        setError(
          providersRes.reason instanceof Error
            ? providersRes.reason.message
            : tRef.current("settings.loadFailed"),
        );
      }

      if (aliasesRes.status === "fulfilled") {
        setAliases(aliasesRes.value);
      }

      setLoading(false);
    },
    [],
  );

  const loadGatewayData = useCallback(async () => {
    setLoading(true);
    setError(null);
    const results = await Promise.allSettled([
      api.listGatewayProviders(),
      api.listGatewayAliases(),
    ]);
    applyGatewayResults(...results);
  }, [applyGatewayResults]);

  const loadHealthOverview = useCallback(() => {
    if (!canEditOrgPrefs) return;
    void apiSettingsOps
      .getOpsHealthOverview()
      .then((res) => setHealthOverview(res))
      .catch(() => {});
  }, [canEditOrgPrefs]);

  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    Promise.allSettled([
      api.listGatewayProviders({ signal: controller.signal }),
      api.listGatewayAliases({ signal: controller.signal }),
    ]).then((results) => {
      if (!active) return;
      applyGatewayResults(...results);
    });
    return () => {
      active = false;
      controller.abort();
    };
  }, [applyGatewayResults]);

  useEffect(() => {
    loadHealthOverview();
  }, [loadHealthOverview, opsRefreshTick]);

  const navGroups = useMemo<NavGroup[]>(() => {
    const groups: NavGroup[] = [
      {
        id: "intelligence",
        label: isZh ? "智能与模型" : "Intelligence",
        items: [
          {
            value: "gateway",
            label: t("settings.tab.gateway"),
            icon: Cpu,
            badge: providers.length > 0 ? String(providers.length) : undefined,
          },
          { value: "aliases", label: t("settings.tab.routing"), icon: GitBranch },
          { value: "engines", label: t("settings.tab.engines"), icon: Server },
          { value: "usage", label: isZh ? "用量与成本" : "Usage & Cost", icon: BarChart3 },
        ],
      },
      {
        id: "connectivity",
        label: isZh ? "连接与通道" : "Connectivity",
        items: [{ value: "channels", label: t("settings.tab.channels"), icon: MessageSquare }],
      },
    ];

    if (canEditOrgPrefs) {
      const govItems: NavGroup["items"] = [];
      if (showTeamTab) {
        govItems.push({ value: "team", label: tOps("ops.settings.tab.team"), icon: Users });
      }
      govItems.push({
        value: "audit",
        label: isZh ? "审计日志" : "Audit Logs",
        icon: FileSearch,
      });
      groups.push({
        id: "governance",
        label: isZh ? "成员与安全" : "Access & Security",
        items: govItems,
      });

      groups.push({
        id: "platform",
        label: isZh ? "平台运维" : "Platform Ops",
        items: [
          {
            value: "ops",
            label: t("settings.tab.ops"),
            icon: Activity,
            badge:
              healthOverview && healthOverview.subsystems.jobs_discarded > 0
                ? String(healthOverview.subsystems.jobs_discarded)
                : undefined,
          },
          { value: "workspace", label: tOps("ops.settings.tab.workspace"), icon: Building2 },
        ],
      });
    }

    groups.push({
      id: "personal",
      label: isZh ? "个人安全" : "Personal",
      items: [{ value: "account", label: tOps("ops.settings.tab.account"), icon: UserCircle2 }],
    });
    return groups;
  }, [canEditOrgPrefs, healthOverview, isZh, providers.length, showTeamTab, t, tOps]);

  const mobileSelectOptions = useMemo<ReadonlyArray<ToneSelectOption>>(
    () =>
      navGroups.flatMap((group) =>
        group.items.map((item) => ({
          value: item.value,
          label: `${group.label} · ${item.label}`,
        })),
      ),
    [navGroups],
  );

  function handleRefreshCurrent() {
    loadHealthOverview();
    if (activeTab === "gateway" || activeTab === "aliases") {
      void loadGatewayData();
    } else if (activeTab === "engines") {
      setEnginesRefreshTick((n) => n + 1);
    } else if (activeTab === "usage") {
      setUsageRefreshTick((n) => n + 1);
    } else if (activeTab === "channels") {
      setChannelsRefreshTick((n) => n + 1);
    } else if (activeTab === "team") {
      setTeamRefreshTick((n) => n + 1);
    } else if (activeTab === "audit") {
      setAuditRefreshTick((n) => n + 1);
    } else if (activeTab === "ops") {
      setOpsRefreshTick((n) => n + 1);
    } else if (activeTab === "account") {
      setAccountRefreshTick((n) => n + 1);
    }
  }

  function handleOpenDashboard() {
    if (onNavigateUri) {
      onNavigateUri("fdb://org-all/dashboard");
    } else if (typeof window !== "undefined") {
      window.location.hash = "#/dashboard";
    }
  }

  const enabledProvidersCount = providers.filter((p) => p.enabled).length;
  const diskPct = healthOverview ? Math.round(healthOverview.storage.used_percent) : null;

  return (
    <div className="space-y-5">
      <TonePageHeader
        title={t("nav.settings")}
        bordered={false}
        actions={
          <>
            <ToneButton variant="ghost" size="sm" onClick={handleOpenDashboard}>
              {tOps("ops.settings.openUsageDashboard")}
              <ArrowUpRight
                className="h-3.5 w-3.5"
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
              />
            </ToneButton>
            <ToneButton
              variant="ghost"
              size="icon-sm"
              loading={loading}
              aria-label={t("common.refresh")}
              onClick={handleRefreshCurrent}
            >
              <RefreshCw
                className="h-3.5 w-3.5"
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
              />
            </ToneButton>
          </>
        }
      />

      {/* Enterprise Control Plane Health Strip (Admin/Owner) */}
      {canEditOrgPrefs && (
        <div className="grid gap-2.5 sm:grid-cols-2 lg:grid-cols-4">
          <button
            type="button"
            onClick={() => setActiveTab("gateway")}
            className="tone-focus flex items-center justify-between gap-2 rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] px-3.5 py-2.5 text-left hover:bg-[var(--tone-bg-subtle)]"
          >
            <span className="flex min-w-0 items-center gap-2">
              <Cpu
                className="h-4 w-4 shrink-0 text-[var(--tone-ink-secondary)]"
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
              />
              <span className="truncate text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink)]">
                {isZh ? "模型网关" : "Model Gateway"}
              </span>
            </span>
            {enabledProvidersCount > 0 ? (
              <span className="tone-tabular shrink-0 font-mono text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                {enabledProvidersCount}/{providers.length}
              </span>
            ) : (
              <ToneBadge tone="warning" className="tone-tabular shrink-0">
                {enabledProvidersCount}/{providers.length}
              </ToneBadge>
            )}
          </button>

          <button
            type="button"
            onClick={() => setActiveTab("gateway")}
            className="tone-focus flex items-center justify-between gap-2 rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] px-3.5 py-2.5 text-left hover:bg-[var(--tone-bg-subtle)]"
          >
            <span className="flex min-w-0 items-center gap-2">
              <Mic
                className="h-4 w-4 shrink-0 text-[var(--tone-ink-secondary)]"
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
              />
              <span className="truncate text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink)]">
                {isZh ? "语音转写 ASR" : "Voice ASR"}
              </span>
            </span>
            <span className="shrink-0 text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
              {healthOverview?.subsystems.asr_configured
                ? isZh
                  ? "已配置"
                  : "Configured"
                : isZh
                  ? "未配置"
                  : "Unset"}
            </span>
          </button>

          <button
            type="button"
            onClick={() => setActiveTab("channels")}
            className="tone-focus flex items-center justify-between gap-2 rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] px-3.5 py-2.5 text-left hover:bg-[var(--tone-bg-subtle)]"
          >
            <span className="flex min-w-0 items-center gap-2">
              <MessageSquare
                className="h-4 w-4 shrink-0 text-[var(--tone-ink-secondary)]"
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
              />
              <span className="truncate text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink)]">
                {isZh ? "消息通道" : "Channels"}
              </span>
            </span>
            <span className="tone-tabular shrink-0 font-mono text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
              {healthOverview
                ? `${healthOverview.subsystems.channels_connected}/${healthOverview.subsystems.channels_total}`
                : "—"}
            </span>
          </button>

          <button
            type="button"
            onClick={() => setActiveTab("ops")}
            className="tone-focus flex items-center justify-between gap-2 rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] px-3.5 py-2.5 text-left hover:bg-[var(--tone-bg-subtle)]"
          >
            <span className="flex min-w-0 items-center gap-2">
              <HardDrive
                className="h-4 w-4 shrink-0 text-[var(--tone-ink-secondary)]"
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
              />
              <span className="truncate text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink)]">
                {isZh ? "系统与存储" : "System & Disk"}
              </span>
            </span>
            {healthOverview?.overall_status === "critical" ||
            healthOverview?.overall_status === "degraded" ? (
              <ToneBadge
                tone={healthOverview.overall_status === "critical" ? "destructive" : "warning"}
                className="tone-tabular shrink-0"
              >
                {diskPct !== null ? `${diskPct}%` : isZh ? "异常" : "Alert"}
              </ToneBadge>
            ) : (
              <span className="tone-tabular shrink-0 font-mono text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                {diskPct !== null ? `${diskPct}%` : "—"}
              </span>
            )}
          </button>
        </div>
      )}

      {/* Mobile Grouped Selector (eliminates hidden overflow tabs on 390px screens) */}
      <div className="lg:hidden">
        <ToneSelect
          size="sm"
          value={activeTab}
          onValueChange={(val) => setActiveTab(val as SettingsTab)}
          options={mobileSelectOptions}
          aria-label={t("nav.settings")}
        />
      </div>

      {error && (
        <ToneAlert tone="destructive" dismissible onDismiss={() => setError(null)}>
          {error}
        </ToneAlert>
      )}

      {/* Desktop Enterprise Control Plane Two-Column Shell */}
      <div className="grid gap-5 lg:grid-cols-[216px_minmax(0,1fr)] lg:items-start">
        <nav
          aria-label={t("nav.settings")}
          className="hidden space-y-4 rounded-[var(--tone-radius-lg)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] p-3 lg:sticky lg:top-4 lg:block"
        >
          {navGroups.map((group) => (
            <div key={group.id} className="space-y-1">
              <div className="px-2.5 pb-0.5 text-[length:var(--tone-text-xs)] font-semibold text-[var(--tone-ink-muted)]">
                {group.label}
              </div>
              {group.items.map((item) => {
                const Icon = item.icon;
                const active = item.value === activeTab;
                return (
                  <button
                    key={item.value}
                    type="button"
                    aria-current={active ? "page" : undefined}
                    onClick={() => setActiveTab(item.value)}
                    className={toneCn(
                      "tone-focus flex w-full items-center justify-between gap-2 rounded-[var(--tone-radius-md)] px-2.5 py-2 text-left text-[length:var(--tone-text-caption)]",
                      active
                        ? "bg-[var(--tone-bg-selected)] font-semibold text-[var(--tone-ink)]"
                        : "font-medium text-[var(--tone-ink-secondary)] hover:bg-[var(--tone-bg-subtle)] hover:text-[var(--tone-ink)]",
                    )}
                  >
                    <span className="flex min-w-0 items-center gap-2">
                      <Icon
                        className={toneCn(
                          "h-4 w-4 shrink-0",
                          active ? "text-[var(--tone-ink)]" : "text-[var(--tone-ink-muted)]",
                        )}
                        strokeWidth={TONE_ICON_STROKE}
                        absoluteStrokeWidth
                      />
                      <span className="truncate">{item.label}</span>
                    </span>
                    {item.badge && (
                      <span className="tone-tabular rounded-[var(--tone-radius-pill)] bg-[var(--tone-bg-subtle)] px-1.5 py-0.5 font-mono text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                        {item.badge}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          ))}
          {canEditOrgPrefs && healthOverview?.security && !healthOverview.security.auth_enabled && (
            <div className="border-t border-[var(--tone-border-subtle)] px-2.5 pt-2.5 text-[length:var(--tone-text-xs)] text-[var(--tone-warning-ink)]">
              <span className="inline-flex items-center gap-1.5">
                <Shield
                  className="h-3.5 w-3.5 shrink-0"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
                {isZh ? "开发免鉴权模式" : "Dev Mode (Auth Off)"}
              </span>
            </div>
          )}
        </nav>

        {/* Active Control Plane Panel */}
        <div className="min-w-0">
          {activeTab === "gateway" && (
            <Suspense fallback={<PanelFallback />}>
              <LazySettingsIntelligenceGateway
                providers={providers}
                defaultCurrency={savedOrgCurrency}
                onProvidersChanged={loadGatewayData}
                onNavigateRouting={() => setActiveTab("aliases")}
              />
            </Suspense>
          )}

          {activeTab === "engines" && (
            <Suspense fallback={<PanelFallback />}>
              <LazySettingsIntelligenceRuntimes
                canEnrollOrgNode={canEditOrgPrefs}
                refreshTick={enginesRefreshTick}
              />
            </Suspense>
          )}

          {activeTab === "aliases" && (
            <Suspense fallback={<PanelFallback />}>
              <LazySettingsIntelligenceRouting
                providers={providers}
                aliases={aliases}
                defaultCurrency={savedOrgCurrency}
                onAliasesChanged={loadGatewayData}
                onNavigateGateway={() => setActiveTab("gateway")}
              />
            </Suspense>
          )}

          {activeTab === "usage" && (
            <Suspense fallback={<PanelFallback />}>
              <LazySettingsUsageTab spaces={sharedSpaces} refreshTick={usageRefreshTick} />
            </Suspense>
          )}

          {activeTab === "channels" && (
            <Suspense fallback={<PanelFallback />}>
              <LazySettingsChannelsTab refreshTick={channelsRefreshTick} />
            </Suspense>
          )}

          {activeTab === "team" && showTeamTab && (
            <Suspense fallback={<PanelFallback />}>
              <LazySettingsTeamTab
                auth={auth}
                authDisabled={authDisabled}
                spaces={sharedSpaces}
                refreshTick={teamRefreshTick}
              />
            </Suspense>
          )}

          {activeTab === "audit" && canEditOrgPrefs && (
            <Suspense fallback={<PanelFallback />}>
              <LazySettingsAuditTab refreshTick={auditRefreshTick} />
            </Suspense>
          )}

          {activeTab === "ops" && canEditOrgPrefs && (
            <Suspense fallback={<PanelFallback />}>
              <LazySettingsOpsTab
                auth={auth}
                authDisabled={authDisabled}
                refreshTick={opsRefreshTick}
              />
            </Suspense>
          )}

          {activeTab === "workspace" && canEditOrgPrefs && (
            <Suspense fallback={<PanelFallback />}>
              <LazySettingsWorkspaceTab
                auth={auth}
                authDisabled={authDisabled}
                healthOverview={healthOverview}
                onOrgUpdated={onOrgUpdated}
              />
            </Suspense>
          )}

          {activeTab === "account" && (
            <Suspense fallback={<PanelFallback />}>
              <LazyAccountSecurityView
                auth={auth}
                authDisabled={authDisabled}
                refreshTick={accountRefreshTick}
                onSignOut={onSignOut}
                onUserUpdated={onUserUpdated}
              />
            </Suspense>
          )}
        </div>
      </div>
    </div>
  );
}
