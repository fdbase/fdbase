import { ArrowUpRight, Globe, KeyRound, Plus, RefreshCw, Save } from "lucide-react";
import {
  type KeyboardEvent,
  Suspense,
  lazy,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import { api, isAbortError } from "@/api";
import { TonePageHeader } from "@/components/tone/page-header";
import { ToneSettingsSection } from "@/components/tone/settings-section";
import { ToneAlert } from "@/components/ui/alert";
import { ToneAvatar } from "@/components/ui/avatar";
import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { ToneCallout } from "@/components/ui/callout";
import { ToneConfirmDialog } from "@/components/ui/confirm-dialog";
import { ToneCopyButton } from "@/components/ui/copy-button";
import { ToneDialog } from "@/components/ui/dialog";
import { ToneField } from "@/components/ui/field";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneInput } from "@/components/ui/input";
import { ToneListCell } from "@/components/ui/list-cell";
import { ToneSegmentedControl, type ToneSegmentedOption } from "@/components/ui/segmented-control";
import { ToneSelect, type ToneSelectOption } from "@/components/ui/select";
import { ToneSpinner } from "@/components/ui/spinner";
import { ToneSwitch } from "@/components/ui/switch";
import { type ToneTabItem, ToneTabs } from "@/components/ui/tabs";
import { toneToast } from "@/components/ui/toaster";
import { apiOps, type OrgUserItem, type SpaceGrantItem, useOpsT } from "@/lib/api-ops";
import { useI18n } from "@/lib/i18n";
import { detectBrowserTimezone } from "@/lib/locale-defaults";
import type { FdbNavigateHandler } from "@/lib/navigation";
import type {
  AuthMeResponse,
  AuthOrg,
  AuthUser,
  ModelAlias,
  ModelProvider,
  OrgMode,
  SpaceSummary,
} from "@/types";

import { RegionPreferenceFields } from "./RegionPreferenceFields";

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
const LazySettingsChannelsTab = lazy(() =>
  import("./SettingsChannelsTab").then((mod) => ({ default: mod.SettingsChannelsTab })),
);
const LazySettingsOpsTab = lazy(() =>
  import("./SettingsOpsTab").then((mod) => ({ default: mod.SettingsOpsTab })),
);
const LazySettingsOidcSection = lazy(() =>
  import("./SettingsOidcSection").then((mod) => ({ default: mod.SettingsOidcSection })),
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

type SettingsTab =
  | "gateway"
  | "engines"
  | "aliases"
  | "channels"
  | "team"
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
    candidate === "channels" ||
    candidate === "team" ||
    candidate === "ops" ||
    candidate === "workspace" ||
    candidate === "account"
  ) {
    return candidate;
  }
  return "gateway";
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
  const { locale, toneLocale, brand, brandName, brandTagline, t } = useI18n();
  const tRef = useRef(t);
  useEffect(() => {
    tRef.current = t;
  }, [t]);
  const onProvidersChangedRef = useRef(onProvidersChanged);
  useEffect(() => {
    onProvidersChangedRef.current = onProvidersChanged;
  }, [onProvidersChanged]);
  const tOps = useOpsT();

  const initialKey = `${initialTargetId ?? ""}|${initialTabQuery ?? ""}`;
  const [tabOverride, setTabOverride] = useState<{
    forKey: string;
    tab: SettingsTab;
  } | null>(null);
  const [enginesRefreshTick, setEnginesRefreshTick] = useState(0);
  const [channelsRefreshTick, setChannelsRefreshTick] = useState(0);
  const [opsRefreshTick, setOpsRefreshTick] = useState(0);
  const [accountRefreshTick, setAccountRefreshTick] = useState(0);

  const [providers, setProviders] = useState<ModelProvider[]>([]);
  const [aliases, setAliases] = useState<ModelAlias[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // Organization Info & Region Preferences (Admin/Owner)
  const [orgNameDraft, setOrgNameDraft] = useState<string | null>(null);
  const [orgModeDraft, setOrgModeDraft] = useState<OrgMode | null>(null);
  const [orgCurrencyDraft, setOrgCurrencyDraft] = useState<string | null>(null);
  const [orgTimezoneDraft, setOrgTimezoneDraft] = useState<string | null>(null);
  const [savingOrgPrefs, setSavingOrgPrefs] = useState(false);
  const [orgPrefsError, setOrgPrefsError] = useState<string | null>(null);
  const [downgradeConfirmOpen, setDowngradeConfirmOpen] = useState(false);
  const tabsScrollRef = useRef<HTMLDivElement | null>(null);

  // Team & Space Access Grants (Admin/Owner, Enterprise mode)
  const [orgUsers, setOrgUsers] = useState<OrgUserItem[]>([]);
  const [fetchedOrgSpaces, setFetchedOrgSpaces] = useState<SpaceSummary[]>([]);
  const orgSpaces = sharedSpaces ?? fetchedOrgSpaces;
  const [teamLoadError, setTeamLoadError] = useState<string | null>(null);
  const [teamRefreshTick, setTeamRefreshTick] = useState(0);
  const [teamLoadedTick, setTeamLoadedTick] = useState(-1);
  const [selectedGrantSpace, setSelectedGrantSpace] = useState("");
  const [spaceGrants, setSpaceGrants] = useState<SpaceGrantItem[]>([]);
  const [grantUserId, setGrantUserId] = useState("");
  const [grantPermission, setGrantPermission] = useState<"read" | "write" | "admin">("write");
  const [savingGrant, setSavingGrant] = useState(false);

  // Add Member Dialog
  const [userDialogOpen, setUserDialogOpen] = useState(false);
  const [creatingUser, setCreatingUser] = useState(false);
  const [userFormError, setUserFormError] = useState<string | null>(null);
  const [newUsername, setNewUsername] = useState("");
  const [newDisplayName, setNewDisplayName] = useState("");
  const [newEmail, setNewEmail] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [newUserRole, setNewUserRole] = useState("member");

  // Disable / Enable / Reset Password
  const [disableUserTarget, setDisableUserTarget] = useState<OrgUserItem | null>(null);
  const [disablingUser, setDisablingUser] = useState(false);
  const [enablingUserId, setEnablingUserId] = useState<string | null>(null);
  const [resetPwTarget, setResetPwTarget] = useState<OrgUserItem | null>(null);
  const [resetPwInput, setResetPwInput] = useState("");
  const [resetPwRequireChange, setResetPwRequireChange] = useState(true);
  const [resettingPw, setResettingPw] = useState(false);
  const [resetPwError, setResetPwError] = useState<string | null>(null);
  const [resetTempPassword, setResetTempPassword] = useState<{
    username: string;
    password: string;
  } | null>(null);

  const savedOrgName = auth?.org.name || "";
  const savedOrgMode: OrgMode = auth?.org.mode || "opc";
  const savedOrgCurrency = auth?.org.base_currency || "USD";
  const savedOrgTimezone = auth?.org.default_timezone || "UTC";

  const orgName = orgNameDraft ?? savedOrgName;
  const orgMode = orgModeDraft ?? savedOrgMode;
  const orgCurrency = orgCurrencyDraft ?? savedOrgCurrency;
  const orgTimezone = orgTimezoneDraft ?? savedOrgTimezone;

  const browserTimezone = useMemo(() => detectBrowserTimezone(), []);
  const canEditOrgPrefs =
    authDisabled || auth?.user.role === "owner" || auth?.user.role === "admin";
  const isOwner = authDisabled || auth?.user.role === "owner";
  const isOpcMode = Boolean(auth && auth.org.mode === "opc");
  const showTeamTab = canEditOrgPrefs && !isOpcMode;

  const rawActiveTab: SettingsTab =
    tabOverride && tabOverride.forKey === initialKey
      ? tabOverride.tab
      : resolveInitialTab(initialTargetId, initialTabQuery);

  const activeTab: SettingsTab = (() => {
    if (
      !canEditOrgPrefs &&
      (rawActiveTab === "team" || rawActiveTab === "ops" || rawActiveTab === "workspace")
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

  const teamLoading = activeTab === "team" && showTeamTab && teamLoadedTick !== teamRefreshTick;
  const orgPrefsDirty =
    Boolean(auth) &&
    (orgName.trim() !== savedOrgName ||
      orgMode !== savedOrgMode ||
      orgCurrency !== savedOrgCurrency ||
      orgTimezone !== savedOrgTimezone);

  useEffect(() => {
    const container = tabsScrollRef.current;
    if (!container) return;
    const activeEl = container.querySelector<HTMLElement>(
      '[aria-selected="true"], [data-selected="true"], [data-active="true"]',
    );
    activeEl?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [activeTab]);

  async function handleSaveOrgPrefs(modeOverride?: OrgMode, confirmedDowngrade = false) {
    const nextMode = modeOverride ?? orgMode;
    if (!auth) return;
    if (!modeOverride && !orgPrefsDirty) return;
    if (isOwner && savedOrgMode === "enterprise" && nextMode === "opc" && !confirmedDowngrade) {
      setDowngradeConfirmOpen(true);
      return;
    }
    setSavingOrgPrefs(true);
    setOrgPrefsError(null);
    try {
      const updated = await api.updateOrganization({
        ...(orgName.trim() && orgName.trim() !== savedOrgName ? { name: orgName.trim() } : {}),
        ...(isOwner && nextMode !== savedOrgMode ? { mode: nextMode } : {}),
        base_currency: orgCurrency,
        default_timezone: orgTimezone,
      });
      setOrgNameDraft(null);
      setOrgModeDraft(null);
      setOrgCurrencyDraft(null);
      setOrgTimezoneDraft(null);
      setDowngradeConfirmOpen(false);
      onOrgUpdated?.(updated.org);
      toneToast.success(t("settings.account.prefsSaved"));
    } catch (err) {
      setOrgPrefsError(err instanceof Error ? err.message : t("settings.saveFailed"));
    } finally {
      setSavingOrgPrefs(false);
    }
  }

  const tabOptions = useMemo<ReadonlyArray<ToneTabItem<SettingsTab>>>(() => {
    const list: Array<ToneTabItem<SettingsTab>> = [
      { value: "gateway", label: t("settings.tab.gateway") },
      { value: "engines", label: t("settings.tab.engines") },
      { value: "aliases", label: t("settings.tab.routing") },
      { value: "channels", label: t("settings.tab.channels") },
    ];
    if (showTeamTab) {
      list.push({ value: "team", label: tOps("ops.settings.tab.team") });
    }
    if (canEditOrgPrefs) {
      list.push(
        { value: "ops", label: t("settings.tab.ops") },
        { value: "workspace", label: tOps("ops.settings.tab.workspace") },
      );
    }
    list.push({ value: "account", label: tOps("ops.settings.tab.account") });
    return list;
  }, [canEditOrgPrefs, showTeamTab, t, tOps]);

  const roleOptions = useMemo<ReadonlyArray<ToneSelectOption>>(
    () => [
      { value: "admin", label: tOps("ops.settings.team.role.admin") },
      { value: "fde", label: tOps("ops.settings.team.role.fde") },
      { value: "member", label: tOps("ops.settings.team.role.member") },
    ],
    [tOps],
  );

  const modeSegmentOptions = useMemo<ReadonlyArray<ToneSegmentedOption<OrgMode>>>(
    () => [
      { value: "opc", label: t("setup.mode.opc.title") },
      { value: "enterprise", label: t("setup.mode.enterprise.title") },
    ],
    [t],
  );

  const grantPermissionOptions = useMemo<ReadonlyArray<ToneSelectOption>>(
    () => [
      { value: "read", label: tOps("ops.settings.grants.perm.read") },
      { value: "write", label: tOps("ops.settings.grants.perm.write") },
      { value: "admin", label: tOps("ops.settings.grants.perm.admin") },
    ],
    [tOps],
  );

  const grantSpaceOptions = useMemo<ReadonlyArray<ToneSelectOption>>(
    () => orgSpaces.map((sp) => ({ value: sp.slug, label: `${sp.name} (${sp.slug})` })),
    [orgSpaces],
  );

  const grantUserOptions = useMemo<ReadonlyArray<ToneSelectOption>>(
    () =>
      orgUsers
        .filter((u) => u.status !== "disabled")
        .map((u) => ({
          value: u.id,
          label: u.display_name ? `${u.display_name} (@${u.username})` : `@${u.username}`,
        })),
    [orgUsers],
  );

  useEffect(() => {
    if (activeTab !== "team" || !showTeamTab) return;
    let active = true;
    const tick = teamRefreshTick;
    const spacesPromise =
      sharedSpaces !== undefined
        ? Promise.resolve(sharedSpaces)
        : api.listSpaces().then((res) => (Array.isArray(res) ? res : (res.items ?? [])));
    void Promise.allSettled([apiOps.listUsers(), spacesPromise])
      .then(([usersRes, spacesRes]) => {
        if (!active) return;
        const usersList = usersRes.status === "fulfilled" ? usersRes.value : [];
        const spacesList = spacesRes.status === "fulfilled" ? spacesRes.value : [];
        if (usersRes.status === "rejected" || spacesRes.status === "rejected") {
          const reason =
            usersRes.status === "rejected"
              ? usersRes.reason
              : spacesRes.status === "rejected"
                ? spacesRes.reason
                : null;
          setTeamLoadError(
            reason instanceof Error ? reason.message : tRef.current("settings.loadFailed"),
          );
        } else {
          setTeamLoadError(null);
        }
        setOrgUsers(usersList);
        if (sharedSpaces === undefined) {
          setFetchedOrgSpaces(spacesList);
        }
        setSelectedGrantSpace((prev) => prev || spacesList[0]?.slug || "");
        const firstActiveUser = usersList.find((u) => u.status !== "disabled");
        setGrantUserId((prev) =>
          prev && usersList.some((u) => u.id === prev && u.status !== "disabled")
            ? prev
            : firstActiveUser?.id || "",
        );
      })
      .finally(() => {
        if (active) setTeamLoadedTick(tick);
      });
    return () => {
      active = false;
    };
  }, [activeTab, showTeamTab, sharedSpaces, teamRefreshTick]);

  useEffect(() => {
    if (activeTab !== "team" || !selectedGrantSpace || !showTeamTab) return;
    let active = true;
    apiOps
      .listSpaceGrants(selectedGrantSpace)
      .then((list) => {
        if (active) setSpaceGrants(list);
      })
      .catch((err) => {
        if (active) {
          setSpaceGrants([]);
          setTeamLoadError(
            err instanceof Error ? err.message : tRef.current("settings.loadFailed"),
          );
        }
      });
    return () => {
      active = false;
    };
  }, [activeTab, showTeamTab, selectedGrantSpace, teamRefreshTick]);

  async function handleCreateUser() {
    if (creatingUser) return;
    if (!newUsername.trim() || !newPassword.trim()) {
      setUserFormError(tOps("ops.settings.team.requiredError"));
      return;
    }
    if (newPassword.length < 8) {
      setUserFormError(t("setup.error.passwordLength"));
      return;
    }
    const trimmedEmail = newEmail.trim();
    if (trimmedEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmedEmail)) {
      setUserFormError(tOps("ops.settings.team.invalidEmail"));
      return;
    }
    setCreatingUser(true);
    setUserFormError(null);
    try {
      const created = await apiOps.createUser({
        username: newUsername.trim(),
        password: newPassword,
        role: newUserRole,
        display_name: newDisplayName.trim() || undefined,
        email: newEmail.trim() || undefined,
      });
      setOrgUsers((prev) => [created, ...prev]);
      setUserDialogOpen(false);
      setNewUsername("");
      setNewDisplayName("");
      setNewEmail("");
      setNewPassword("");
      toneToast.success(tOps("ops.settings.team.userCreatedToast", { username: created.username }));
    } catch (err) {
      setUserFormError(err instanceof Error ? err.message : t("settings.saveFailed"));
    } finally {
      setCreatingUser(false);
    }
  }

  async function handleDisableUser() {
    if (!disableUserTarget || disablingUser) return;
    const target = disableUserTarget;
    setDisablingUser(true);
    try {
      const updated = await apiOps.disableUser(target.id);
      setOrgUsers((prev) =>
        prev.map((u) => (u.id === target.id ? { ...u, ...updated, status: "disabled" } : u)),
      );
      setDisableUserTarget(null);
      toneToast.success(tOps("ops.settings.team.userDisabledToast", { username: target.username }));
    } catch (err) {
      const msg = err instanceof Error ? err.message : t("settings.saveFailed");
      setError(msg);
      toneToast.error(msg);
      setDisableUserTarget(null);
    } finally {
      setDisablingUser(false);
    }
  }

  async function handleEnableUser(target: OrgUserItem) {
    if (enablingUserId) return;
    setEnablingUserId(target.id);
    try {
      const updated = await apiOps.enableUser(target.id);
      setOrgUsers((prev) =>
        prev.map((u) => (u.id === target.id ? { ...u, ...updated, status: "active" } : u)),
      );
      toneToast.success(tOps("ops.settings.team.userEnabledToast", { username: target.username }));
    } catch (err) {
      const msg = err instanceof Error ? err.message : t("settings.saveFailed");
      setError(msg);
      toneToast.error(msg);
    } finally {
      setEnablingUserId(null);
    }
  }

  async function handleResetUserPassword() {
    if (!resetPwTarget || resettingPw) return;
    const target = resetPwTarget;
    const trimmed = resetPwInput.trim();
    if (trimmed && trimmed.length < 8) {
      setResetPwError(t("setup.error.passwordLength"));
      return;
    }
    setResettingPw(true);
    setResetPwError(null);
    try {
      const res = await apiOps.adminResetUserPassword(target.id, {
        ...(trimmed ? { new_password: trimmed } : {}),
        require_change: resetPwRequireChange,
      });
      setResetPwTarget(null);
      setResetPwInput("");
      if (res.temporary_password) {
        setResetTempPassword({ username: target.username, password: res.temporary_password });
      }
      toneToast.success(tOps("ops.settings.team.resetPasswordDone", { username: target.username }));
    } catch (err) {
      setResetPwError(err instanceof Error ? err.message : t("settings.saveFailed"));
    } finally {
      setResettingPw(false);
    }
  }

  async function handleUpsertSpaceGrant() {
    if (!selectedGrantSpace || !grantUserId || savingGrant) return;
    setSavingGrant(true);
    setError(null);
    try {
      const saved = await apiOps.upsertSpaceGrant(selectedGrantSpace, {
        subject_type: "user",
        subject_id: grantUserId,
        permission: grantPermission,
      });
      setSpaceGrants((prev) => {
        const exists = prev.some((g) => g.subject_id === saved.subject_id);
        return exists
          ? prev.map((g) => (g.subject_id === saved.subject_id ? saved : g))
          : [saved, ...prev];
      });
      toneToast.success(tOps("ops.settings.grants.savedToast"));
    } catch (err) {
      setError(err instanceof Error ? err.message : t("settings.saveFailed"));
    } finally {
      setSavingGrant(false);
    }
  }

  function handleUserDialogKeyDown(e: KeyboardEvent<HTMLInputElement>) {
    if (e.key === "Enter" && !e.nativeEvent.isComposing && e.keyCode !== 229) {
      e.preventDefault();
      void handleCreateUser();
    }
  }

  function handleResetPwKeyDown(e: KeyboardEvent<HTMLInputElement>) {
    if (e.key === "Enter" && !e.nativeEvent.isComposing && e.keyCode !== 229) {
      e.preventDefault();
      void handleResetUserPassword();
    }
  }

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

  function handleOpenDashboard() {
    if (onNavigateUri) {
      onNavigateUri("fdb://org-all/dashboard");
    } else if (typeof window !== "undefined") {
      window.location.hash = "#/dashboard";
    }
  }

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
              loading={loading || teamLoading}
              aria-label={t("common.refresh")}
              onClick={() => {
                if (activeTab === "gateway" || activeTab === "aliases") {
                  void loadGatewayData();
                } else if (activeTab === "engines") {
                  setEnginesRefreshTick((n) => n + 1);
                } else if (activeTab === "channels") {
                  setChannelsRefreshTick((n) => n + 1);
                } else if (activeTab === "team") {
                  setTeamRefreshTick((n) => n + 1);
                } else if (activeTab === "ops") {
                  setOpsRefreshTick((n) => n + 1);
                } else if (activeTab === "account") {
                  setAccountRefreshTick((n) => n + 1);
                }
              }}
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

      <div ref={tabsScrollRef} className="tone-scrollbar -mx-1 overflow-x-auto px-1 pb-1">
        <div className="inline-flex min-w-full pr-4">
          <ToneTabs
            aria-label={t("nav.settings")}
            size="sm"
            items={tabOptions}
            value={activeTab}
            onChange={setActiveTab}
            locale={toneLocale}
          />
        </div>
      </div>

      {error && (
        <ToneAlert tone="destructive" dismissible onDismiss={() => setError(null)}>
          {error}
        </ToneAlert>
      )}

      {/* TAB 1: Model Gateway */}
      {activeTab === "gateway" && (
        <Suspense
          fallback={
            <div className="flex min-h-[160px] items-center justify-center">
              <ToneSpinner size="sm" label={t("common.loading")} />
            </div>
          }
        >
          <LazySettingsIntelligenceGateway
            providers={providers}
            defaultCurrency={savedOrgCurrency}
            onProvidersChanged={loadGatewayData}
          />
        </Suspense>
      )}

      {/* TAB 2: Execution Engines */}
      {activeTab === "engines" && (
        <Suspense
          fallback={
            <div className="flex min-h-[160px] items-center justify-center">
              <ToneSpinner size="sm" label={t("common.loading")} />
            </div>
          }
        >
          <LazySettingsIntelligenceRuntimes
            canEnrollOrgNode={canEditOrgPrefs}
            refreshTick={enginesRefreshTick}
          />
        </Suspense>
      )}

      {/* TAB 3: Routing & Resilience */}
      {activeTab === "aliases" && (
        <Suspense
          fallback={
            <div className="flex min-h-[160px] items-center justify-center">
              <ToneSpinner size="sm" label={t("common.loading")} />
            </div>
          }
        >
          <LazySettingsIntelligenceRouting
            providers={providers}
            aliases={aliases}
            defaultCurrency={savedOrgCurrency}
            onAliasesChanged={loadGatewayData}
          />
        </Suspense>
      )}

      {/* TAB 4: Channels */}
      {activeTab === "channels" && (
        <Suspense
          fallback={
            <div className="flex min-h-[160px] items-center justify-center">
              <ToneSpinner size="sm" label={t("common.loading")} />
            </div>
          }
        >
          <LazySettingsChannelsTab refreshTick={channelsRefreshTick} />
        </Suspense>
      )}

      {/* TAB 5: Team & Identity (Admin/Owner in Enterprise mode — Members, Space Grants, Enterprise OIDC SSO) */}
      {activeTab === "team" && showTeamTab && (
        <div className="space-y-6">
          {teamLoadError && (
            <ToneAlert
              tone="destructive"
              dismissible
              onDismiss={() => setTeamLoadError(null)}
              action={
                <ToneButton
                  variant="ghost"
                  size="xs"
                  onClick={() => setTeamRefreshTick((n) => n + 1)}
                >
                  {tOps("ops.settings.ops.retryBtn")}
                </ToneButton>
              }
            >
              {teamLoadError}
            </ToneAlert>
          )}

          {resetTempPassword && (
            <ToneCallout
              tone="success"
              title={`${tOps("ops.settings.team.tempPasswordBanner")} · @${resetTempPassword.username}`}
              action={
                <ToneButton variant="ghost" size="xs" onClick={() => setResetTempPassword(null)}>
                  {t("common.close")}
                </ToneButton>
              }
              locale={toneLocale}
            >
              <div className="mt-1.5 flex items-center justify-between gap-2 rounded-[var(--tone-radius-sm)] bg-[var(--tone-bg-subtle)] px-3 py-1.5">
                <code className="min-w-0 truncate font-mono text-[length:var(--tone-text-xs)] text-[var(--tone-ink)]">
                  {resetTempPassword.password}
                </code>
                <ToneCopyButton
                  value={resetTempPassword.password}
                  label={t("settings.ops.copy")}
                  copiedLabel={t("settings.ops.copied")}
                  size="sm"
                  locale={toneLocale}
                />
              </div>
            </ToneCallout>
          )}

          <ToneSettingsSection
            title={tOps("ops.settings.team.usersTitle")}
            status={
              <span className="tone-tabular text-[length:var(--tone-text-sm)] text-[var(--tone-ink-muted)]">
                {orgUsers.length}
              </span>
            }
            contentClassName="p-0"
            footer={
              <div className="flex w-full justify-end">
                <ToneButton
                  variant="primary"
                  size="sm"
                  onClick={() => {
                    setUserFormError(null);
                    setNewUsername("");
                    setNewDisplayName("");
                    setNewEmail("");
                    setNewPassword("");
                    setNewUserRole("member");
                    setUserDialogOpen(true);
                  }}
                >
                  <Plus
                    className="h-3.5 w-3.5"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                  {tOps("ops.settings.team.addUser")}
                </ToneButton>
              </div>
            }
          >
            {orgUsers.length === 0 ? (
              <p className="px-5 py-5 text-[length:var(--tone-text-caption)] text-[var(--tone-ink-muted)]">
                {teamLoading ? t("common.loading") : tOps("ops.settings.team.empty")}
              </p>
            ) : (
              <div className="divide-y divide-[var(--tone-border-subtle)]">
                {orgUsers.map((u) => {
                  const isSelf = auth?.user.id === u.id;
                  const isDisabled = u.status === "disabled";
                  const canManage = !isSelf && u.role !== "owner";
                  const displayName = u.display_name || u.username;
                  return (
                    <ToneListCell
                      key={u.id}
                      showChevron={false}
                      title={
                        <span className="inline-flex flex-wrap items-center gap-2.5">
                          <ToneAvatar name={displayName} seed={u.username} size="sm" />
                          <span className="text-[length:var(--tone-text-caption)] font-semibold text-[var(--tone-ink)]">
                            {displayName}
                          </span>
                          <span className="font-mono text-[length:var(--tone-text-xs)] font-normal text-[var(--tone-ink-muted)]">
                            @{u.username}
                          </span>
                          <ToneBadge tone="neutral">{u.role}</ToneBadge>
                          {isDisabled && (
                            <ToneBadge tone="warning">{t("common.disabled")}</ToneBadge>
                          )}
                        </span>
                      }
                      description={
                        u.email ? (
                          <span className="pl-[38px] font-mono text-[length:var(--tone-text-xs)]">
                            {u.email}
                          </span>
                        ) : undefined
                      }
                      trailing={
                        canManage ? (
                          <span className="inline-flex items-center gap-1.5">
                            {!isDisabled && (
                              <ToneButton
                                variant="ghost"
                                size="xs"
                                onClick={() => {
                                  setResetPwError(null);
                                  setResetPwInput("");
                                  setResetPwRequireChange(true);
                                  setResetPwTarget(u);
                                }}
                              >
                                <KeyRound
                                  className="h-3.5 w-3.5"
                                  strokeWidth={TONE_ICON_STROKE}
                                  absoluteStrokeWidth
                                />
                                {tOps("ops.settings.team.resetPasswordBtn")}
                              </ToneButton>
                            )}
                            {isDisabled ? (
                              <ToneButton
                                variant="secondary"
                                size="xs"
                                loading={enablingUserId === u.id}
                                onClick={() => void handleEnableUser(u)}
                              >
                                {tOps("ops.settings.team.enableBtn")}
                              </ToneButton>
                            ) : (
                              <ToneButton
                                variant="ghost"
                                size="xs"
                                aria-label={`${tOps("ops.settings.team.disableBtn")} ${displayName}`}
                                className="text-[var(--tone-danger-ink)] hover:bg-[var(--tone-danger-soft)]"
                                onClick={() => setDisableUserTarget(u)}
                              >
                                {tOps("ops.settings.team.disableBtn")}
                              </ToneButton>
                            )}
                          </span>
                        ) : undefined
                      }
                    />
                  );
                })}
              </div>
            )}
          </ToneSettingsSection>

          <ToneSettingsSection title={tOps("ops.settings.grants.title")} bordered>
            <div className="space-y-4">
              <div className="grid gap-3 sm:grid-cols-12 sm:items-end">
                <ToneField
                  controlId="grant-space"
                  label={tOps("ops.settings.grants.space")}
                  className="sm:col-span-4"
                >
                  <ToneSelect
                    id="grant-space"
                    size="sm"
                    value={selectedGrantSpace}
                    onValueChange={setSelectedGrantSpace}
                    options={grantSpaceOptions}
                    aria-label={tOps("ops.settings.grants.space")}
                  />
                </ToneField>
                <ToneField
                  controlId="grant-user"
                  label={tOps("ops.settings.grants.user")}
                  className="sm:col-span-4"
                >
                  <ToneSelect
                    id="grant-user"
                    size="sm"
                    value={grantUserId}
                    onValueChange={setGrantUserId}
                    options={grantUserOptions}
                    aria-label={tOps("ops.settings.grants.user")}
                  />
                </ToneField>
                <ToneField
                  controlId="grant-perm"
                  label={tOps("ops.settings.grants.permission")}
                  className="sm:col-span-2"
                >
                  <ToneSelect
                    id="grant-perm"
                    size="sm"
                    value={grantPermission}
                    onValueChange={(v) => setGrantPermission(v as "read" | "write" | "admin")}
                    options={grantPermissionOptions}
                    aria-label={tOps("ops.settings.grants.permission")}
                  />
                </ToneField>
                <div className="sm:col-span-2">
                  <ToneButton
                    variant="secondary"
                    size="sm"
                    className="w-full"
                    loading={savingGrant}
                    disabled={!selectedGrantSpace || !grantUserId}
                    onClick={() => void handleUpsertSpaceGrant()}
                  >
                    {tOps("ops.settings.grants.saveBtn")}
                  </ToneButton>
                </div>
              </div>

              {spaceGrants.length === 0 ? (
                <p className="text-[length:var(--tone-text-sm)] text-[var(--tone-ink-muted)]">
                  {tOps("ops.settings.grants.empty")}
                </p>
              ) : (
                <div className="divide-y divide-[var(--tone-border-subtle)] border-t border-[var(--tone-border-subtle)]">
                  {spaceGrants.map((g) => {
                    const matchedUser = orgUsers.find((u) => u.id === g.subject_id);
                    return (
                      <ToneListCell
                        key={g.id}
                        showChevron={false}
                        title={
                          <span className="font-mono text-[length:var(--tone-text-sm)] text-[var(--tone-ink)]">
                            {matchedUser
                              ? `${matchedUser.display_name || matchedUser.username} (@${matchedUser.username})`
                              : `${g.subject_type}:${g.subject_id}`}
                          </span>
                        }
                        trailing={
                          <ToneBadge tone={g.permission === "admin" ? "info" : "neutral"}>
                            {g.permission}
                          </ToneBadge>
                        }
                        className="min-h-[44px] px-0 py-2"
                      />
                    );
                  })}
                </div>
              )}
            </div>
          </ToneSettingsSection>

          <Suspense
            fallback={
              <div className="flex min-h-[120px] items-center justify-center">
                <ToneSpinner size="sm" label={t("common.loading")} />
              </div>
            }
          >
            <LazySettingsOidcSection refreshTick={teamRefreshTick} />
          </Suspense>
        </div>
      )}

      {/* TAB 6: Ops & Compliance (Admin/Owner only) */}
      {activeTab === "ops" && canEditOrgPrefs && (
        <Suspense
          fallback={
            <div className="flex min-h-[160px] items-center justify-center">
              <ToneSpinner size="sm" label={t("common.loading")} />
            </div>
          }
        >
          <LazySettingsOpsTab
            auth={auth}
            authDisabled={authDisabled}
            refreshTick={opsRefreshTick}
          />
        </Suspense>
      )}

      {/* TAB 7: Workspace Info (Admin/Owner only — Domain B Org Info, Mode & Region) */}
      {activeTab === "workspace" && canEditOrgPrefs && (
        <div className="space-y-6">
          <ToneSettingsSection
            title={brandName}
            hint={`${brandTagline} · ${brand.ecosystem}`}
            status={
              authDisabled ? <ToneBadge tone="neutral">{t("common.devMode")}</ToneBadge> : undefined
            }
            footer={
              auth ? (
                <div className="flex w-full flex-wrap items-center justify-between gap-2">
                  {isOpcMode && isOwner ? (
                    <ToneButton
                      variant="secondary"
                      size="sm"
                      loading={savingOrgPrefs}
                      onClick={() => void handleSaveOrgPrefs("enterprise")}
                    >
                      {tOps("ops.settings.workspace.upgradeEnterprise")}
                    </ToneButton>
                  ) : (
                    <span />
                  )}
                  <ToneButton
                    variant="primary"
                    size="sm"
                    loading={savingOrgPrefs}
                    disabled={!orgPrefsDirty}
                    onClick={() => void handleSaveOrgPrefs()}
                  >
                    <Save
                      className="h-3.5 w-3.5"
                      strokeWidth={TONE_ICON_STROKE}
                      absoluteStrokeWidth
                    />
                    {t("settings.account.savePrefs")}
                  </ToneButton>
                </div>
              ) : undefined
            }
          >
            {auth && (
              <div className="space-y-4">
                {orgPrefsError && (
                  <ToneAlert
                    tone="destructive"
                    dismissible
                    onDismiss={() => setOrgPrefsError(null)}
                  >
                    {orgPrefsError}
                  </ToneAlert>
                )}

                <div className="grid gap-4 sm:grid-cols-2">
                  <ToneField
                    controlId="settings-org-name"
                    label={tOps("ops.settings.workspace.orgName")}
                  >
                    <ToneInput
                      id="settings-org-name"
                      size="sm"
                      value={orgName}
                      onChange={(e) => {
                        setOrgNameDraft(e.target.value);
                        setOrgPrefsError(null);
                      }}
                    />
                  </ToneField>

                  <ToneField label={tOps("ops.settings.workspace.mode")}>
                    {isOwner ? (
                      <ToneSegmentedControl
                        size="sm"
                        options={modeSegmentOptions}
                        value={orgMode}
                        onChange={(next) => {
                          setOrgModeDraft(next);
                          setOrgPrefsError(null);
                        }}
                        aria-label={tOps("ops.settings.workspace.mode")}
                      />
                    ) : (
                      <div className="pt-1">
                        <ToneBadge tone="neutral">
                          {savedOrgMode === "opc"
                            ? t("setup.mode.opc.title")
                            : t("setup.mode.enterprise.title")}
                        </ToneBadge>
                      </div>
                    )}
                  </ToneField>
                </div>

                {browserTimezone !== orgTimezone && (
                  <div className="flex justify-end">
                    <ToneButton
                      variant="ghost"
                      size="xs"
                      disabled={savingOrgPrefs}
                      onClick={() => {
                        setOrgTimezoneDraft(browserTimezone);
                        setOrgPrefsError(null);
                      }}
                    >
                      <Globe
                        className="h-3.5 w-3.5"
                        strokeWidth={TONE_ICON_STROKE}
                        absoluteStrokeWidth
                      />
                      {t("settings.account.useBrowserTz")}
                    </ToneButton>
                  </div>
                )}

                <RegionPreferenceFields
                  idPrefix="settings-org"
                  layout="row"
                  currency={orgCurrency}
                  timezone={orgTimezone}
                  onCurrencyChange={(next) => {
                    setOrgCurrencyDraft(next);
                    setOrgPrefsError(null);
                  }}
                  onTimezoneChange={(next) => {
                    setOrgTimezoneDraft(next);
                    setOrgPrefsError(null);
                  }}
                  currencyLabel={t("settings.account.currency")}
                  timezoneLabel={t("settings.account.timezone")}
                  locale={locale}
                />
              </div>
            )}
          </ToneSettingsSection>
        </div>
      )}

      {/* TAB 8: Domain C — Account & Security (Accessible to ALL roles) */}
      {activeTab === "account" && (
        <Suspense
          fallback={
            <div className="flex min-h-[160px] items-center justify-center">
              <ToneSpinner size="sm" label={t("common.loading")} />
            </div>
          }
        >
          <LazyAccountSecurityView
            auth={auth}
            authDisabled={authDisabled}
            refreshTick={accountRefreshTick}
            onSignOut={onSignOut}
            onUserUpdated={onUserUpdated}
          />
        </Suspense>
      )}

      {/* Add Org User Dialog */}
      <ToneDialog
        open={userDialogOpen}
        onClose={() => {
          if (!creatingUser) setUserDialogOpen(false);
        }}
        closeDisabled={creatingUser}
        title={tOps("ops.settings.team.addUser")}
        maxWidth="sm"
        locale={toneLocale}
        footer={
          <>
            <ToneButton
              variant="secondary"
              size="sm"
              disabled={creatingUser}
              onClick={() => setUserDialogOpen(false)}
            >
              {t("common.cancel")}
            </ToneButton>
            <ToneButton
              variant="primary"
              size="sm"
              loading={creatingUser}
              onClick={() => void handleCreateUser()}
            >
              {t("common.create")}
            </ToneButton>
          </>
        }
      >
        <div className="space-y-3.5">
          {userFormError && <ToneAlert tone="destructive">{userFormError}</ToneAlert>}
          <div className="grid gap-3 sm:grid-cols-2">
            <ToneField
              controlId="new-user-username"
              label={tOps("ops.settings.team.username")}
              required
            >
              <ToneInput
                id="new-user-username"
                value={newUsername}
                onChange={(e) => setNewUsername(e.target.value)}
                onKeyDown={handleUserDialogKeyDown}
                className="font-mono"
              />
            </ToneField>
            <ToneField controlId="new-user-role" label={tOps("ops.settings.team.role")}>
              <ToneSelect
                id="new-user-role"
                value={newUserRole}
                onValueChange={setNewUserRole}
                options={roleOptions}
                aria-label={tOps("ops.settings.team.role")}
              />
            </ToneField>
          </div>
          <ToneField
            controlId="new-user-display"
            label={tOps("ops.settings.team.displayName")}
            optionalLabel={t("common.optional")}
          >
            <ToneInput
              id="new-user-display"
              value={newDisplayName}
              onChange={(e) => setNewDisplayName(e.target.value)}
              onKeyDown={handleUserDialogKeyDown}
            />
          </ToneField>
          <ToneField
            controlId="new-user-email"
            label={tOps("ops.settings.team.email")}
            optionalLabel={t("common.optional")}
          >
            <ToneInput
              id="new-user-email"
              type="email"
              value={newEmail}
              onChange={(e) => setNewEmail(e.target.value)}
              onKeyDown={handleUserDialogKeyDown}
            />
          </ToneField>
          <ToneField controlId="new-user-pass" label={tOps("ops.settings.team.password")} required>
            <ToneInput
              id="new-user-pass"
              type="password"
              togglePassword
              value={newPassword}
              onChange={(e) => setNewPassword(e.target.value)}
              onKeyDown={handleUserDialogKeyDown}
            />
          </ToneField>
        </div>
      </ToneDialog>

      {/* Admin Reset Member Password Dialog */}
      <ToneDialog
        open={resetPwTarget !== null}
        onClose={() => {
          if (!resettingPw) setResetPwTarget(null);
        }}
        closeDisabled={resettingPw}
        title={
          resetPwTarget
            ? `${tOps("ops.settings.team.resetPasswordTitle")} · @${resetPwTarget.username}`
            : tOps("ops.settings.team.resetPasswordTitle")
        }
        maxWidth="sm"
        locale={toneLocale}
        footer={
          <>
            <ToneButton
              variant="secondary"
              size="sm"
              disabled={resettingPw}
              onClick={() => setResetPwTarget(null)}
            >
              {t("common.cancel")}
            </ToneButton>
            <ToneButton
              variant="primary"
              size="sm"
              loading={resettingPw}
              onClick={() => void handleResetUserPassword()}
            >
              {tOps("ops.settings.team.resetPasswordBtn")}
            </ToneButton>
          </>
        }
      >
        <div className="space-y-3.5">
          {resetPwError && <ToneAlert tone="destructive">{resetPwError}</ToneAlert>}
          <ToneField
            controlId="admin-reset-pw"
            label={t("auth.newPassword")}
            optionalLabel={t("common.optional")}
          >
            <ToneInput
              id="admin-reset-pw"
              type="password"
              togglePassword
              value={resetPwInput}
              onChange={(e) => {
                setResetPwInput(e.target.value);
                if (resetPwError) setResetPwError(null);
              }}
              onKeyDown={handleResetPwKeyDown}
              placeholder={tOps("ops.settings.team.resetPasswordOptional")}
            />
          </ToneField>
          <ToneSwitch
            tone="primary"
            checked={resetPwRequireChange}
            onCheckedChange={setResetPwRequireChange}
            label={tOps("ops.settings.team.requireChange")}
            locale={toneLocale}
          />
        </div>
      </ToneDialog>

      {/* Disable User Confirm */}
      <ToneConfirmDialog
        open={disableUserTarget !== null}
        onClose={() => {
          if (!disablingUser) setDisableUserTarget(null);
        }}
        onConfirm={() => void handleDisableUser()}
        title={tOps("ops.settings.team.disableBtn")}
        message={
          disableUserTarget
            ? tOps("ops.settings.team.disableConfirm", { username: disableUserTarget.username })
            : undefined
        }
        confirmLabel={tOps("ops.settings.team.disableBtn")}
        cancelLabel={t("common.cancel")}
        destructive
        loading={disablingUser}
        locale={toneLocale}
      />

      {/* Enterprise -> OPC Downgrade Confirm */}
      <ToneConfirmDialog
        open={downgradeConfirmOpen}
        onClose={() => {
          if (!savingOrgPrefs) setDowngradeConfirmOpen(false);
        }}
        onConfirm={() => void handleSaveOrgPrefs(undefined, true)}
        title={tOps("ops.settings.workspace.downgradeTitle")}
        message={tOps("ops.settings.workspace.downgradeConfirm")}
        confirmLabel={tOps("ops.settings.workspace.downgradeBtn")}
        cancelLabel={t("common.cancel")}
        destructive
        loading={savingOrgPrefs}
        locale={toneLocale}
      />
    </div>
  );
}
