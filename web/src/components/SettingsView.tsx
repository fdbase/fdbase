import {
  Activity,
  ArrowUpCircle,
  ArrowUpRight,
  BarChart3,
  Building2,
  Cpu,
  FileSearch,
  GitBranch,
  HardDrive,
  MessageSquare,
  Package,
  RefreshCw,
  Server,
  Shield,
  UserCircle2,
  Users,
} from "lucide-react";
import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from "react";

import { api, isAbortError } from "@/api";
import { TonePageHeader } from "@/components/tone/page-header";
import { ToneAlert, type ToneAlertTone } from "@/components/ui/alert";
import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { ToneCard } from "@/components/ui/card";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneL2Disclosure } from "@/components/ui/l2-disclosure";
import { ToneSelect, type ToneSelectOption } from "@/components/ui/select";
import { ToneSidebarNav, type ToneSidebarNavGroup } from "@/components/ui/sidebar-nav";
import { ToneSkeleton } from "@/components/ui/skeleton";
import { ToneTransitionPanel } from "@/components/ui/transition-panel";
import { apiSettingsOps, type OpsHealthOverview } from "@/lib/api-settings-ops";
import { formatHumanError } from "@/lib/human-error";
import { useI18n } from "@/lib/i18n";
import type { FdbNavigateHandler } from "@/lib/navigation";
import { shouldShowL0UpdateDot } from "@/lib/system-update";
import {
  type ShellSlotEntry,
  useShellCapabilities,
  useVisibleShellSlots,
} from "@/shell/plugin-registry";
import { useOptionalShellAuth } from "@/shell/shell-hooks";
import type {
  AuthMeResponse,
  AuthOrg,
  AuthUser,
  ModelAlias,
  ModelProvider,
  SpaceSummary,
  SystemUpdateStatus,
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
const LazySettingsTeamTab = lazy(() =>
  import("./settings/SettingsTeamTab").then((mod) => ({ default: mod.SettingsTeamTab })),
);
const LazySettingsAuditTab = lazy(() =>
  import("./settings/SettingsAuditTab").then((mod) => ({ default: mod.SettingsAuditTab })),
);
const LazySettingsOpsTab = lazy(() =>
  import("./SettingsOpsTab").then((mod) => ({ default: mod.SettingsOpsTab })),
);
const LazySystemVersionTab = lazy(() =>
  import("./SystemVersionTab").then((mod) => ({ default: mod.SystemVersionTab })),
);
const LazySettingsWorkspaceTab = lazy(() =>
  import("./settings/SettingsWorkspaceTab").then((mod) => ({
    default: mod.SettingsWorkspaceTab,
  })),
);
const LazyFitoutCenterTab = lazy(() =>
  import("./fitout/FitoutCenterTab").then((mod) => ({
    default: mod.FitoutCenterTab,
  })),
);
const LazyAccountSecurityView = lazy(() =>
  import("./AccountSecurityView").then((mod) => ({ default: mod.AccountSecurityView })),
);

export interface SettingsViewProps {
  auth: AuthMeResponse | null;
  authDisabled: boolean;
  spaces?: SpaceSummary[];
  updateStatus?: SystemUpdateStatus | null;
  onUpdateStatusChange?: (status: SystemUpdateStatus | null) => void;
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
  | "fitouts"
  | "audit"
  | "ops"
  | "version"
  | "workspace"
  | "account";

const SETTINGS_TAB_ORDER: ReadonlyArray<SettingsTab> = [
  "workspace",
  "team",
  "gateway",
  "channels",
  "usage",
  "fitouts",
  "version",
  "aliases",
  "engines",
  "audit",
  "ops",
  "account",
];

function resolveInitialTab(targetId?: string, tabQuery?: string): SettingsTab {
  const candidate = tabQuery || targetId;
  if (candidate === "routing") return "aliases";
  if (candidate === "system") return "version";
  if (
    candidate === "gateway" ||
    candidate === "engines" ||
    candidate === "aliases" ||
    candidate === "usage" ||
    candidate === "channels" ||
    candidate === "team" ||
    candidate === "fitouts" ||
    candidate === "audit" ||
    candidate === "ops" ||
    candidate === "version" ||
    candidate === "workspace" ||
    candidate === "account"
  ) {
    return candidate;
  }
  return "gateway";
}

interface SettingsErrorState {
  tone: ToneAlertTone;
  title: string;
  description: string;
  technicalDetail?: string;
  showGatewayShortcut?: boolean;
}

function buildSettingsErrorState(
  err: unknown,
  t: Parameters<typeof formatHumanError>[1],
  isZh: boolean,
): SettingsErrorState {
  const presented = formatHumanError(err, t, "settings.loadFailed");
  const rawLower = (presented.technicalDetail ?? "").toLowerCase();
  if (
    rawLower.includes("unknown key id") ||
    rawLower.includes("decrypt provider") ||
    rawLower.includes("credential_decrypt_failed")
  ) {
    return {
      tone: "warning",
      title: isZh ? "部分模型供应商密钥需要重新保存" : "Provider credentials need re-entry",
      description: isZh
        ? "实例主密钥已更换，旧密文无法读取。请前往模型网关重新填写受影响供应商的 API Key 或将其移除。"
        : "The instance master key changed and stored ciphertexts can no longer be decrypted. Re-enter or remove the affected provider in Model Gateway.",
      technicalDetail: presented.technicalDetail,
      showGatewayShortcut: true,
    };
  }
  return {
    tone: "destructive",
    title: presented.title,
    description: presented.message,
    technicalDetail: presented.technicalDetail,
  };
}

interface SettingsTabSlotPayload {
  refreshTick: number;
}

function renderSettingsTabSlot(
  slot: ShellSlotEntry<SettingsTabSlotPayload>,
  payload: SettingsTabSlotPayload,
) {
  if (typeof slot.render === "function") {
    return slot.render(payload);
  }
  if (slot.lazyComponent) {
    const LazyTabComponent = slot.lazyComponent;
    return <LazyTabComponent refreshTick={payload.refreshTick} />;
  }
  if (slot.component) {
    const TabComponent = slot.component;
    return <TabComponent />;
  }
  return null;
}

function PanelFallback() {
  return (
    <ToneCard className="space-y-4 p-5">
      <ToneSkeleton variant="text" className="h-5 w-40" />
      <ToneSkeleton variant="text" className="h-12 w-full" />
      <ToneSkeleton variant="text" className="h-12 w-full" />
    </ToneCard>
  );
}

export function SettingsView({
  auth,
  authDisabled,
  spaces: sharedSpaces,
  updateStatus = null,
  onUpdateStatusChange,
  onSignOut,
  onProvidersChanged,
  onOrgUpdated,
  onUserUpdated,
  onNavigateUri,
  initialTargetId,
  initialTabQuery,
}: SettingsViewProps) {
  const { locale, toneLocale, t } = useI18n();
  const isZh = locale === "zh-CN";
  const shellCapabilities = useShellCapabilities();
  const registeredSettingsTabs = useVisibleShellSlots<SettingsTabSlotPayload>("settings.tab");
  const channelsTabSlot = useMemo(
    () =>
      registeredSettingsTabs.find(
        (slot) => slot.id === "settings.tab.channels" || slot.meta?.tabKey === "channels",
      ),
    [registeredSettingsTabs],
  );
  const channelsEnabled = Boolean(
    channelsTabSlot &&
    shellCapabilities.isExtensionEnabled("ext-channels", ["mod-channels", "channels"]),
  );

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
  const [fitoutsRefreshTick, setFitoutsRefreshTick] = useState(0);
  const [opsRefreshTick, setOpsRefreshTick] = useState(0);
  const [versionRefreshTick, setVersionRefreshTick] = useState(0);
  const [accountRefreshTick, setAccountRefreshTick] = useState(0);

  const [providers, setProviders] = useState<ModelProvider[]>([]);
  const [aliases, setAliases] = useState<ModelAlias[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<SettingsErrorState | null>(null);
  const [healthOverview, setHealthOverview] = useState<OpsHealthOverview | null>(null);

  const savedOrgCurrency = auth?.org.base_currency || "USD";
  const shellAuth = useOptionalShellAuth();
  const canEditOrgPrefs =
    authDisabled || auth?.user.role === "owner" || auth?.user.role === "admin";
  const isOpcMode = shellAuth ? shellAuth.isPersonalMode : Boolean(auth && auth.org.mode === "opc");
  const showTeamTab = canEditOrgPrefs && !isOpcMode;
  const showAuditTab = canEditOrgPrefs && !isOpcMode;

  const rawActiveTab: SettingsTab =
    tabOverride && tabOverride.forKey === initialKey
      ? tabOverride.tab
      : resolveInitialTab(initialTargetId, initialTabQuery);

  const activeTab: SettingsTab = (() => {
    if (
      !canEditOrgPrefs &&
      (rawActiveTab === "team" ||
        rawActiveTab === "fitouts" ||
        rawActiveTab === "audit" ||
        rawActiveTab === "ops" ||
        rawActiveTab === "version" ||
        rawActiveTab === "workspace")
    ) {
      return "account";
    }
    if ((rawActiveTab === "team" || rawActiveTab === "audit") && isOpcMode) {
      return "workspace";
    }
    if (rawActiveTab === "channels" && !channelsEnabled) {
      return "gateway";
    }
    return rawActiveTab;
  })();

  const prevTabRef = useRef<SettingsTab>(activeTab);
  const [tabDirection, setTabDirection] = useState(1);

  const setActiveTab = useCallback(
    (next: SettingsTab) => {
      const prevIdx = SETTINGS_TAB_ORDER.indexOf(prevTabRef.current);
      const nextIdx = SETTINGS_TAB_ORDER.indexOf(next);
      setTabDirection(nextIdx >= prevIdx ? 1 : -1);
      prevTabRef.current = next;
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
        setError(null);
        onProvidersChangedRef.current?.(providersRes.value.length);
      } else if (!isAbortError(providersRes.reason)) {
        setError(buildSettingsErrorState(providersRes.reason, tRef.current, isZh));
      }

      if (aliasesRes.status === "fulfilled") {
        setAliases(aliasesRes.value);
      }

      setLoading(false);
    },
    [isZh],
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

  // Official ToneSidebarNav groups: clear mental hierarchy (Daily Management vs Advanced Ops & Engines vs Personal)
  const sidebarGroups = useMemo<ReadonlyArray<ToneSidebarNavGroup>>(() => {
    const iconProps = {
      size: 16,
      strokeWidth: TONE_ICON_STROKE,
      absoluteStrokeWidth: true,
    } as const;

    const dailyItems: ToneSidebarNavGroup["items"][number][] = [];
    if (canEditOrgPrefs) {
      dailyItems.push({
        id: "workspace",
        label: t("ops.settings.tab.workspace"),
        icon: <Building2 {...iconProps} />,
      });
    }
    if (showTeamTab) {
      dailyItems.push({
        id: "team",
        label: t("ops.settings.tab.team"),
        icon: <Users {...iconProps} />,
      });
    }
    dailyItems.push({
      id: "gateway",
      label: t("settings.tab.gateway"),
      icon: <Cpu {...iconProps} />,
      badge: providers.length > 0 ? providers.length : undefined,
    });
    if (channelsEnabled) {
      dailyItems.push({
        id: "channels",
        label: t("settings.tab.channels"),
        icon: <MessageSquare {...iconProps} />,
      });
    }
    dailyItems.push({
      id: "usage",
      label: isZh ? "用量与成本" : "Usage & Cost",
      icon: <BarChart3 {...iconProps} />,
    });
    if (canEditOrgPrefs) {
      dailyItems.push({
        id: "fitouts",
        label: isZh ? "精装中心" : "Fit-Out Center",
        icon: <Package {...iconProps} />,
      });
      dailyItems.push({
        id: "version",
        label: t("settings.tab.version"),
        icon: <ArrowUpCircle {...iconProps} />,
        badge: shouldShowL0UpdateDot(updateStatus) ? "•" : undefined,
      });
    }

    const advancedItems: ToneSidebarNavGroup["items"][number][] = [
      { id: "aliases", label: t("settings.tab.routing"), icon: <GitBranch {...iconProps} /> },
      { id: "engines", label: t("settings.tab.engines"), icon: <Server {...iconProps} /> },
    ];
    if (showAuditTab) {
      advancedItems.push({
        id: "audit",
        label: isZh ? "审计日志" : "Audit Logs",
        icon: <FileSearch {...iconProps} />,
      });
    }
    if (canEditOrgPrefs) {
      advancedItems.push({
        id: "ops",
        label: t("settings.tab.ops"),
        icon: <Activity {...iconProps} />,
        badge:
          healthOverview && healthOverview.subsystems.jobs_discarded > 0
            ? healthOverview.subsystems.jobs_discarded
            : undefined,
      });
    }

    const groups: ToneSidebarNavGroup[] = [
      {
        label: isZh ? "日常管理" : "General",
        items: dailyItems,
      },
      {
        label: isZh ? "高级运维与引擎" : "Advanced Ops & Engines",
        items: advancedItems,
      },
      {
        label: isZh ? "个人" : "Personal",
        items: [
          {
            id: "account",
            label: t("ops.settings.tab.account"),
            icon: <UserCircle2 {...iconProps} />,
          },
        ],
      },
    ];

    return groups;
  }, [
    canEditOrgPrefs,
    channelsEnabled,
    healthOverview,
    isZh,
    providers.length,
    showAuditTab,
    showTeamTab,
    t,
    updateStatus,
  ]);

  const mobileSelectOptions = useMemo<ReadonlyArray<ToneSelectOption>>(
    () =>
      sidebarGroups.flatMap((group) =>
        group.items.map((item) => ({
          value: item.id,
          label: group.label ? `${group.label} · ${item.label}` : item.label,
        })),
      ),
    [sidebarGroups],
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
    } else if (activeTab === "fitouts") {
      setFitoutsRefreshTick((n) => n + 1);
    } else if (activeTab === "version") {
      setVersionRefreshTick((n) => n + 1);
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
  const unreadableProvidersCount = providers.filter(
    (p) => p.last_probe_error === "credential_decrypt_failed",
  ).length;
  const diskPct = healthOverview ? Math.round(healthOverview.storage.used_percent) : null;
  const gatewayNeedsAttention =
    !loading && (enabledProvidersCount === 0 || unreadableProvidersCount > 0);
  const channelsDisconnected = Boolean(
    channelsEnabled &&
    healthOverview &&
    healthOverview.subsystems.channels_total > 0 &&
    healthOverview.subsystems.channels_connected < healthOverview.subsystems.channels_total,
  );
  const storageNeedsAttention =
    healthOverview?.overall_status === "critical" || healthOverview?.overall_status === "degraded";
  const jobsNeedsAttention = Boolean(
    healthOverview && healthOverview.subsystems.jobs_discarded > 0,
  );
  // Health-quiet, alert-only posture bar: stays hidden when all subsystems are healthy
  const showInfraPosture =
    canEditOrgPrefs &&
    activeTab !== "account" &&
    (gatewayNeedsAttention || channelsDisconnected || storageNeedsAttention || jobsNeedsAttention);
  const formattedError = error;

  return (
    <div className="min-w-0 space-y-6">
      <TonePageHeader
        title={t("nav.settings")}
        bordered
        actions={
          <>
            {activeTab === "usage" && (
              <ToneButton variant="ghost" size="sm" onClick={handleOpenDashboard}>
                {t("ops.settings.openUsageDashboard")}
                <ArrowUpRight
                  className="h-3.5 w-3.5"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
              </ToneButton>
            )}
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

      {/* Mobile Grouped Selector */}
      <div className="w-full min-w-0 lg:hidden">
        <ToneSelect
          size="sm"
          value={activeTab}
          onValueChange={(val) => setActiveTab(val as SettingsTab)}
          options={mobileSelectOptions}
          aria-label={t("nav.settings")}
        />
      </div>

      {/* Calm Two-Column Settings Shell: Official ToneSidebarNav + spacious reading spine */}
      <div className="grid min-w-0 gap-6 lg:grid-cols-[204px_minmax(0,1fr)] lg:items-start lg:gap-8">
        <div className="hidden lg:sticky lg:top-4 lg:block lg:border-r lg:border-[var(--tone-border-subtle)] lg:pr-5">
          <ToneSidebarNav
            groups={sidebarGroups}
            activeId={activeTab}
            onSelect={(id) => setActiveTab(id as SettingsTab)}
            ariaLabel={t("nav.settings")}
            locale={toneLocale}
          />

          {canEditOrgPrefs && healthOverview?.security && !healthOverview.security.auth_enabled && (
            <div className="mt-4 border-t border-[var(--tone-border-subtle)] px-2.5 pt-3 text-[length:var(--tone-text-xs)] text-[var(--tone-warning-ink)]">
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
        </div>

        {/* Active Panel Column */}
        <div className="min-w-0 max-w-[840px] space-y-6">
          {/* Health-quiet, alert-only posture bar — renders only when an actionable issue exists */}
          {showInfraPosture && (
            <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1.5 border-b border-[var(--tone-border-subtle)] pb-3">
              {gatewayNeedsAttention && (
                <ToneButton
                  variant="ghost"
                  size="xs"
                  onClick={() => setActiveTab("gateway")}
                  className="text-[var(--tone-ink-secondary)]"
                >
                  <Cpu
                    className="h-3.5 w-3.5 text-[var(--tone-ink-muted)]"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                  <span>{isZh ? "AI 模型" : "AI Models"}</span>
                  <ToneBadge tone="warning" className="tone-tabular">
                    {unreadableProvidersCount > 0
                      ? isZh
                        ? "密钥需重填"
                        : "Key Expired"
                      : isZh
                        ? "待配置"
                        : "Unset"}
                  </ToneBadge>
                </ToneButton>
              )}

              {channelsDisconnected && healthOverview && (
                <ToneButton
                  variant="ghost"
                  size="xs"
                  onClick={() => setActiveTab("channels")}
                  className="text-[var(--tone-ink-secondary)]"
                >
                  <MessageSquare
                    className="h-3.5 w-3.5 text-[var(--tone-ink-muted)]"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                  <span>{isZh ? "消息通道" : "Channels"}</span>
                  <ToneBadge tone="warning" className="tone-tabular">
                    {`${healthOverview.subsystems.channels_connected}/${healthOverview.subsystems.channels_total}`}
                  </ToneBadge>
                </ToneButton>
              )}

              {storageNeedsAttention && healthOverview && (
                <ToneButton
                  variant="ghost"
                  size="xs"
                  onClick={() => setActiveTab("ops")}
                  className="text-[var(--tone-ink-secondary)]"
                >
                  <HardDrive
                    className="h-3.5 w-3.5 text-[var(--tone-ink-muted)]"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                  <span>{isZh ? "存储空间" : "Storage"}</span>
                  <ToneBadge
                    tone={healthOverview.overall_status === "critical" ? "destructive" : "warning"}
                    className="tone-tabular"
                  >
                    {diskPct !== null ? `${diskPct}%` : isZh ? "异常" : "Alert"}
                  </ToneBadge>
                </ToneButton>
              )}

              {jobsNeedsAttention && healthOverview && (
                <ToneButton
                  variant="ghost"
                  size="xs"
                  onClick={() => setActiveTab("ops")}
                  className="text-[var(--tone-ink-secondary)]"
                >
                  <Activity
                    className="h-3.5 w-3.5 text-[var(--tone-ink-muted)]"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                  <span>{isZh ? "后台任务" : "Jobs"}</span>
                  <ToneBadge tone="warning" className="tone-tabular">
                    {isZh
                      ? `${healthOverview.subsystems.jobs_discarded} 项异常`
                      : `${healthOverview.subsystems.jobs_discarded} failed`}
                  </ToneBadge>
                </ToneButton>
              )}
            </div>
          )}

          {/* Structured P1-10 actionable alert scoped to the relevant panel */}
          {formattedError && activeTab !== "account" && (
            <ToneAlert
              tone={formattedError.tone}
              title={formattedError.title}
              dismissible
              onDismiss={() => setError(null)}
              locale={toneLocale}
              action={
                <>
                  {formattedError.showGatewayShortcut && activeTab !== "gateway" && (
                    <ToneButton
                      variant="secondary"
                      size="xs"
                      onClick={() => setActiveTab("gateway")}
                    >
                      {isZh ? "前往模型网关" : "Open Gateway"}
                    </ToneButton>
                  )}
                  <ToneButton
                    variant="secondary"
                    size="xs"
                    loading={loading}
                    onClick={() => void loadGatewayData()}
                  >
                    {t("common.retry")}
                  </ToneButton>
                </>
              }
            >
              <div className="space-y-2">
                <div>{formattedError.description}</div>
                {formattedError.technicalDetail && (
                  <ToneL2Disclosure
                    label={t("l2.technicalDetails")}
                    copyValue={formattedError.technicalDetail}
                    copyLabel={t("l2.copyDiagnostics")}
                    locale={toneLocale}
                  >
                    <code className="block break-all font-mono">
                      {formattedError.technicalDetail}
                    </code>
                  </ToneL2Disclosure>
                )}
              </div>
            </ToneAlert>
          )}

          <ToneTransitionPanel activeKey={activeTab} direction={tabDirection}>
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

            {activeTab === "channels" && channelsEnabled && channelsTabSlot && (
              <Suspense fallback={<PanelFallback />}>
                {renderSettingsTabSlot(channelsTabSlot, { refreshTick: channelsRefreshTick })}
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

            {activeTab === "audit" && showAuditTab && (
              <Suspense fallback={<PanelFallback />}>
                <LazySettingsAuditTab refreshTick={auditRefreshTick} />
              </Suspense>
            )}

            {activeTab === "ops" && canEditOrgPrefs && (
              <Suspense fallback={<PanelFallback />}>
                <LazySettingsOpsTab
                  auth={auth}
                  authDisabled={authDisabled}
                  spaces={sharedSpaces}
                  refreshTick={opsRefreshTick}
                />
              </Suspense>
            )}

            {activeTab === "fitouts" && canEditOrgPrefs && (
              <Suspense fallback={<PanelFallback />}>
                <LazyFitoutCenterTab
                  spaces={sharedSpaces}
                  refreshTick={fitoutsRefreshTick}
                  canManage={canEditOrgPrefs}
                />
              </Suspense>
            )}

            {activeTab === "version" && canEditOrgPrefs && (
              <Suspense fallback={<PanelFallback />}>
                <LazySystemVersionTab
                  refreshTick={versionRefreshTick}
                  initialStatus={updateStatus}
                  onStatusChange={onUpdateStatusChange}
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
          </ToneTransitionPanel>
        </div>
      </div>
    </div>
  );
}
